import crypto from 'node:crypto';
import type { GitHubWebhookAckDTO } from '@shipit/shared';
import { z } from 'zod';
import {
  gitHubWebhookRepository,
  type GitHubWebhookRepository,
  type ReconciledRepositoryUpdate,
  type SupportedInstallationRepositoriesWebhookAction,
  type SupportedInstallationWebhookAction,
  type SupportedRepositoryWebhookAction,
} from '../../repositories/githubWebhook.repository.js';
import { AppError } from '../../utils/errors.js';
import { GitHubLosslessJsonError, parseLosslessGitHubJson } from './github.client.js';
import {
  GitHubApiError,
  GitHubInstallationPersistenceError,
  GitHubNotConfiguredError,
  GitHubWebhookAppMismatchError,
  GitHubWebhookHeaderError,
  GitHubWebhookPayloadError,
  GitHubWebhookSignatureError,
} from './github.errors.js';
import { githubPositiveBigIntSchema } from './github.identity.js';
import type { GitHubAppConfig, GitHubRepositoryDiscoveryProvider } from './github.types.js';

const SIGNATURE_256_PATTERN = /^sha256=([0-9a-f]{64})$/i;
const WEBHOOK_EVENT_HEADER_PATTERN = /^[a-zA-Z0-9_.-]{1,100}$/;
const WEBHOOK_DELIVERY_HEADER_PATTERN = /^[A-Za-z0-9._:-]{1,255}$/;
const SUPPORTED_INSTALLATION_ACTIONS = new Set<SupportedInstallationWebhookAction>([
  'created',
  'suspend',
  'unsuspend',
  'deleted',
]);
const SUPPORTED_REPOSITORY_ACTIONS = new Set<SupportedRepositoryWebhookAction>([
  'renamed',
  'edited',
  'archived',
  'unarchived',
  'deleted',
]);
const SUPPORTED_INSTALLATION_REPOSITORIES_ACTIONS =
  new Set<SupportedInstallationRepositoriesWebhookAction>(['added', 'removed']);

const installationWebhookEnvelopeSchema = z.object({
  action: z.enum(['created', 'suspend', 'unsuspend', 'deleted']),
  installation: z.object({
    id: githubPositiveBigIntSchema,
    app_id: githubPositiveBigIntSchema,
    account: z.object({
      id: githubPositiveBigIntSchema,
      login: z.string().min(1),
      type: z.enum(['User', 'Organization']),
    }),
    target_type: z.string().min(1).optional(),
    repository_selection: z.string().min(1).optional(),
    permissions: z.record(z.string(), z.string()).optional(),
    suspended_at: z.string().datetime({ offset: true }).nullable().optional().default(null),
  }),
});

const webhookInstallationRefSchema = z.object({
  id: githubPositiveBigIntSchema,
  app_id: githubPositiveBigIntSchema.optional(),
});

const webhookRepoRefSchema = z.object({
  id: githubPositiveBigIntSchema,
});

const repositoryWebhookEnvelopeSchema = z.object({
  action: z.enum(['renamed', 'edited', 'archived', 'unarchived', 'deleted']),
  installation: webhookInstallationRefSchema.optional(),
  repository: webhookRepoRefSchema,
});

const installationRepositoriesWebhookEnvelopeSchema = z.object({
  action: z.enum(['added', 'removed']),
  installation: webhookInstallationRefSchema,
  repositories_added: z.array(webhookRepoRefSchema).optional().default([]),
  repositories_removed: z.array(webhookRepoRefSchema).optional().default([]),
});

export interface GitHubWebhookInput {
  readonly rawBody: Buffer;
  readonly signature256: string | undefined;
  readonly event: string | undefined;
  readonly deliveryId: string | undefined;
}

/**
 * Verifies the GitHub `X-Hub-Signature-256` HMAC-SHA256 header against exact raw bytes
 * using constant-time comparison. Fails closed on missing secret, malformed header, or mismatch.
 */
export function verifyGitHubWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  webhookSecret: string,
): void {
  if (!webhookSecret || webhookSecret.trim().length === 0) {
    throw new GitHubNotConfiguredError('GitHub webhook secret is not configured');
  }

  if (typeof signatureHeader !== 'string') {
    throw new GitHubWebhookSignatureError();
  }

  const match = SIGNATURE_256_PATTERN.exec(signatureHeader);
  const hexDigest = match?.[1];
  if (!hexDigest) {
    throw new GitHubWebhookSignatureError();
  }

  const expectedDigest = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest();
  const providedDigest = Buffer.from(hexDigest, 'hex');

  if (
    providedDigest.length !== expectedDigest.length ||
    !crypto.timingSafeEqual(providedDigest, expectedDigest)
  ) {
    throw new GitHubWebhookSignatureError();
  }
}

export class GitHubWebhookService {
  readonly #config: GitHubAppConfig | null;
  private readonly webhookRepository: GitHubWebhookRepository;
  private readonly repositoryDiscoveryService: GitHubRepositoryDiscoveryProvider | undefined;

  constructor(
    config: GitHubAppConfig | null,
    webhookRepository: GitHubWebhookRepository = gitHubWebhookRepository,
    repositoryDiscoveryService?: GitHubRepositoryDiscoveryProvider,
  ) {
    this.#config = config;
    this.webhookRepository = webhookRepository;
    this.repositoryDiscoveryService = repositoryDiscoveryService;
  }

  public async handleWebhook(input: GitHubWebhookInput): Promise<GitHubWebhookAckDTO> {
    if (!this.#config || !this.#config.webhookSecret) {
      throw new GitHubNotConfiguredError('GitHub webhook verification is not configured');
    }

    verifyGitHubWebhookSignature(input.rawBody, input.signature256, this.#config.webhookSecret);

    const event = typeof input.event === 'string' ? input.event.trim() : '';
    if (!WEBHOOK_EVENT_HEADER_PATTERN.test(event)) {
      throw new GitHubWebhookHeaderError('Missing or invalid X-GitHub-Event header');
    }

    const deliveryId = typeof input.deliveryId === 'string' ? input.deliveryId.trim() : '';
    if (!WEBHOOK_DELIVERY_HEADER_PATTERN.test(deliveryId)) {
      throw new GitHubWebhookHeaderError('Missing or invalid X-GitHub-Delivery header');
    }

    if (input.rawBody.length === 0) {
      throw new GitHubWebhookPayloadError('Webhook payload must not be empty');
    }

    let parsedPayload: unknown;
    try {
      parsedPayload = parseLosslessGitHubJson(input.rawBody.toString('utf8'));
    } catch (error) {
      if (error instanceof GitHubLosslessJsonError || error instanceof SyntaxError) {
        throw new GitHubWebhookPayloadError('Malformed JSON webhook payload');
      }
      throw error;
    }

    if (typeof parsedPayload !== 'object' || parsedPayload === null || Array.isArray(parsedPayload)) {
      throw new GitHubWebhookPayloadError('Webhook payload must be a JSON object');
    }

    const payloadRecord = parsedPayload as Record<string, unknown>;
    const rawAction =
      typeof payloadRecord.action === 'string' && payloadRecord.action.trim().length > 0
        ? payloadRecord.action.trim()
        : null;

    if (event === 'repository') {
      if (!rawAction) {
        throw new GitHubWebhookPayloadError('Repository webhook payload is missing action');
      }

      if (!SUPPORTED_REPOSITORY_ACTIONS.has(rawAction as SupportedRepositoryWebhookAction)) {
        return this.acknowledgeUnsupportedEvent(deliveryId, event, rawAction);
      }

      const validated = repositoryWebhookEnvelopeSchema.safeParse(parsedPayload);
      if (!validated.success) {
        throw new GitHubWebhookPayloadError('Invalid GitHub repository webhook payload');
      }

      const { action, installation, repository } = validated.data;
      if (!installation) {
        return this.acknowledgeUnsupportedEvent(deliveryId, event, action);
      }

      return this.handleRepositoryLifecycleWebhook({
        deliveryId,
        event: 'repository',
        action,
        githubInstallationId: installation.id,
        payloadAppId: installation.app_id,
        targetRepositoryIds: [repository.id],
        isDeletion: action === 'deleted',
        deletedRepositoryId: action === 'deleted' ? repository.id : undefined,
      });
    }

    if (event === 'installation_repositories') {
      if (!rawAction) {
        throw new GitHubWebhookPayloadError(
          'Installation repositories webhook payload is missing action',
        );
      }

      if (
        !SUPPORTED_INSTALLATION_REPOSITORIES_ACTIONS.has(
          rawAction as SupportedInstallationRepositoriesWebhookAction,
        )
      ) {
        return this.acknowledgeUnsupportedEvent(deliveryId, event, rawAction);
      }

      const validated = installationRepositoriesWebhookEnvelopeSchema.safeParse(parsedPayload);
      if (!validated.success) {
        throw new GitHubWebhookPayloadError(
          'Invalid GitHub installation_repositories webhook payload',
        );
      }

      const { action, installation, repositories_added, repositories_removed } = validated.data;
      const rawRefs = action === 'added' ? repositories_added : repositories_removed;
      const uniqueRepoIds: bigint[] = [];
      const seenRepoIds = new Set<bigint>();
      for (const ref of rawRefs) {
        if (!seenRepoIds.has(ref.id)) {
          seenRepoIds.add(ref.id);
          uniqueRepoIds.push(ref.id);
        }
      }

      return this.handleRepositoryLifecycleWebhook({
        deliveryId,
        event: 'installation_repositories',
        action,
        githubInstallationId: installation.id,
        payloadAppId: installation.app_id,
        targetRepositoryIds: uniqueRepoIds,
        isDeletion: false,
      });
    }

    if (event !== 'installation') {
      return this.acknowledgeUnsupportedEvent(deliveryId, event, rawAction);
    }

    if (!rawAction) {
      throw new GitHubWebhookPayloadError('Installation webhook payload is missing action');
    }

    if (!SUPPORTED_INSTALLATION_ACTIONS.has(rawAction as SupportedInstallationWebhookAction)) {
      return this.acknowledgeUnsupportedEvent(deliveryId, event, rawAction);
    }

    const validated = installationWebhookEnvelopeSchema.safeParse(parsedPayload);
    if (!validated.success) {
      throw new GitHubWebhookPayloadError('Invalid GitHub installation webhook payload');
    }

    const { action, installation } = validated.data;
    if (installation.app_id !== BigInt(this.#config.appId)) {
      throw new GitHubWebhookAppMismatchError();
    }

    try {
      const result = await this.webhookRepository.processInstallationEvent({
        deliveryId,
        action,
        installation: {
          id: installation.id,
          appId: installation.app_id,
          accountId: installation.account.id,
          accountLogin: installation.account.login,
          accountType: installation.account.type === 'Organization' ? 'ORGANIZATION' : 'USER',
          targetType: installation.target_type ?? installation.account.type,
          repositorySelection: installation.repository_selection,
          permissions: installation.permissions,
          suspendedAt: installation.suspended_at ? new Date(installation.suspended_at) : null,
        },
      });

      if (result.deduplicated) {
        return {
          received: true,
          deliveryId,
          event,
          action,
          status: 'deduplicated',
        };
      }

      if (result.outcome === 'IGNORED_UNKNOWN_INSTALLATION') {
        return {
          received: true,
          deliveryId,
          event,
          action,
          status: 'ignored',
          reason: 'unknown_installation',
        };
      }

      return {
        received: true,
        deliveryId,
        event,
        action,
        status: 'processed',
      };
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }

      throw new GitHubInstallationPersistenceError(
        'Failed to process GitHub webhook installation update',
      );
    }
  }

  private async handleRepositoryLifecycleWebhook(params: {
    readonly deliveryId: string;
    readonly event: 'repository' | 'installation_repositories';
    readonly action: string;
    readonly githubInstallationId: bigint;
    readonly payloadAppId?: bigint;
    readonly targetRepositoryIds: readonly bigint[];
    readonly isDeletion: boolean;
    readonly deletedRepositoryId?: bigint;
  }): Promise<GitHubWebhookAckDTO> {
    if (!this.#config) {
      throw new GitHubNotConfiguredError('GitHub webhook verification is not configured');
    }

    const expectedAppId = BigInt(this.#config.appId);
    if (params.payloadAppId !== undefined && params.payloadAppId !== expectedAppId) {
      throw new GitHubWebhookAppMismatchError();
    }

    try {
      const prepared = await this.webhookRepository.prepareRepositoryWebhookSync({
        deliveryId: params.deliveryId,
        githubInstallationId: params.githubInstallationId,
        expectedAppId,
        targetRepositoryIds: params.targetRepositoryIds,
      });

      if (prepared.status === 'deduplicated') {
        return {
          received: true,
          deliveryId: params.deliveryId,
          event: params.event,
          action: params.action,
          status: 'deduplicated',
        };
      }

      if (prepared.status === 'ignored_unknown') {
        const result = await this.webhookRepository.processRepositoryLifecycleEvent({
          deliveryId: params.deliveryId,
          event: params.event,
          action: params.action,
          githubInstallationId: params.githubInstallationId,
          expectedAppId,
          payload:
            params.isDeletion && params.deletedRepositoryId !== undefined
              ? { mode: 'deleted', repositoryId: params.deletedRepositoryId }
              : { mode: 'reconcile', updates: [] },
        });

        if (result.deduplicated) {
          return {
            received: true,
            deliveryId: params.deliveryId,
            event: params.event,
            action: params.action,
            status: 'deduplicated',
          };
        }

        return {
          received: true,
          deliveryId: params.deliveryId,
          event: params.event,
          action: params.action,
          status: 'ignored',
          reason: 'unknown_installation',
        };
      }

      let result;
      if (params.isDeletion && params.deletedRepositoryId !== undefined) {
        result = await this.webhookRepository.processRepositoryLifecycleEvent({
          deliveryId: params.deliveryId,
          event: params.event,
          action: params.action,
          githubInstallationId: params.githubInstallationId,
          expectedAppId,
          payload: {
            mode: 'deleted',
            repositoryId: params.deletedRepositoryId,
          },
        });
      } else {
        const updates: ReconciledRepositoryUpdate[] = [];
        const nonDeletedSelections = prepared.matchedSelections.filter(
          (row) => row.syncStatus !== 'DELETED',
        );

        if (prepared.installationStatus === 'ACTIVE' && nonDeletedSelections.length > 0) {
          if (!this.repositoryDiscoveryService) {
            throw new GitHubNotConfiguredError(
              'GitHub repository discovery service is not configured for webhook reconciliation',
            );
          }

          const byRepoId = new Map<bigint, Record<string, number>>();
          for (const row of nonDeletedSelections) {
            const map = byRepoId.get(row.githubRepositoryId) ?? {};
            map[row.id] = row.lastSyncedAt.getTime();
            byRepoId.set(row.githubRepositoryId, map);
          }

          // Reconcile authoritative live repository state from GitHub outside any DB lock
          for (const [repoId, expectedLastSyncedAtByRowId] of byRepoId.entries()) {
            const lookup = await this.repositoryDiscoveryService.inspectInstallationRepositoryById(
              prepared.connectedByUserId,
              params.githubInstallationId,
              repoId,
            );

            if (!lookup.repository && lookup.truncated) {
              throw new GitHubApiError(
                'Unable to verify repository state during webhook reconciliation because discovery exceeded the page cap',
                502,
                502,
              );
            }

            updates.push({
              repositoryId: repoId,
              expectedLastSyncedAtByRowId,
              state: lookup.repository
                ? { kind: 'found', repository: lookup.repository }
                : { kind: 'absent' },
            });
          }
        }

        result = await this.webhookRepository.processRepositoryLifecycleEvent({
          deliveryId: params.deliveryId,
          event: params.event,
          action: params.action,
          githubInstallationId: params.githubInstallationId,
          expectedAppId,
          payload: {
            mode: 'reconcile',
            updates,
          },
        });
      }

      if (result.deduplicated) {
        return {
          received: true,
          deliveryId: params.deliveryId,
          event: params.event,
          action: params.action,
          status: 'deduplicated',
        };
      }

      if (result.outcome === 'IGNORED_UNKNOWN_INSTALLATION') {
        return {
          received: true,
          deliveryId: params.deliveryId,
          event: params.event,
          action: params.action,
          status: 'ignored',
          reason: 'unknown_installation',
        };
      }

      return {
        received: true,
        deliveryId: params.deliveryId,
        event: params.event,
        action: params.action,
        status: 'processed',
      };
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }

      throw new GitHubInstallationPersistenceError(
        'Failed to process GitHub repository webhook update',
      );
    }
  }

  private async acknowledgeUnsupportedEvent(
    deliveryId: string,
    event: string,
    action: string | null,
  ): Promise<GitHubWebhookAckDTO> {
    try {
      const result = await this.webhookRepository.recordIgnoredDelivery({
        deliveryId,
        event,
        action,
        outcome: 'IGNORED_UNSUPPORTED_EVENT',
      });

      return result.deduplicated
        ? {
            received: true,
            deliveryId,
            event,
            action,
            status: 'deduplicated',
          }
        : {
            received: true,
            deliveryId,
            event,
            action,
            status: 'ignored',
            reason: 'unsupported_event',
          };
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }

      throw new GitHubInstallationPersistenceError(
        'Failed to record GitHub webhook delivery',
      );
    }
  }
}

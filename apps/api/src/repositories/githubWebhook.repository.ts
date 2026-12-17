import {
  type GitHubAccountType,
  type GitHubInstallation,
  type GitHubInstallationStatus,
  type GitHubWebhookDelivery,
  type GitHubWebhookDeliveryOutcome,
  Prisma,
  type ProjectGitHubRepositorySyncOperationState,
  type ProjectGitHubRepositorySyncStatus,
} from '@prisma/client';
import type { GitHubSyncFailureCode } from '@shipit/shared';
import { GitHubWebhookAppMismatchError } from '../integrations/github/github.errors.js';
import { isSyncInProgressStale } from '../integrations/github/github.sync-reliability.js';
import type { GitHubRepositorySummary } from '../integrations/github/github.types.js';
import { prisma } from './prisma.js';
import {
  nextMonotonicSyncTimestamp,
  projectGitHubRepositoryRepository,
} from './projectGitHubRepository.repository.js';

export type SupportedInstallationWebhookAction = 'created' | 'suspend' | 'unsuspend' | 'deleted';
export type SupportedRepositoryWebhookAction =
  | 'renamed'
  | 'edited'
  | 'archived'
  | 'unarchived'
  | 'deleted';
export type SupportedInstallationRepositoriesWebhookAction = 'added' | 'removed';

export interface MatchedSelectedRepositoryState {
  readonly id: string;
  readonly projectId: string;
  readonly githubRepositoryId: bigint;
  readonly syncStatus: ProjectGitHubRepositorySyncStatus;
  readonly lastSyncedAt: Date;
}

export type PrepareRepositoryWebhookSyncResult =
  | {
      readonly status: 'deduplicated';
      readonly outcome: GitHubWebhookDeliveryOutcome;
    }
  | {
      readonly status: 'ignored_unknown';
    }
  | {
      readonly status: 'ready';
      readonly installationId: string;
      readonly installationStatus: GitHubInstallationStatus;
      readonly connectedByUserId: string;
      readonly matchedSelections: readonly MatchedSelectedRepositoryState[];
    };

export type ReconciledRepositoryUpdate = {
  readonly repositoryId: bigint;
  readonly expectedLastSyncedAtByRowId: Readonly<Record<string, number>>;
  readonly attemptCount?: number;
  readonly state:
    | { readonly kind: 'found'; readonly repository: GitHubRepositorySummary }
    | { readonly kind: 'absent' };
};

export interface RecordRepositoryWebhookSyncFailureParams {
  readonly githubInstallationId: bigint;
  readonly expectedAppId: bigint;
  readonly repositoryId: bigint;
  readonly expectedLastSyncedAtByRowId: Readonly<Record<string, number>>;
  readonly errorCode: GitHubSyncFailureCode;
  readonly retryable: boolean;
  readonly attemptCount: number;
}

export interface ProcessRepositoryLifecycleWebhookParams {
  readonly deliveryId: string;
  readonly event: 'repository' | 'installation_repositories';
  readonly action: string;
  readonly githubInstallationId: bigint;
  readonly expectedAppId: bigint;
  readonly payload:
    | {
        readonly mode: 'deleted';
        readonly repositoryId: bigint;
      }
    | {
        readonly mode: 'reconcile';
        readonly updates: readonly ReconciledRepositoryUpdate[];
      };
}

export interface ProcessInstallationWebhookEventParams {
  readonly deliveryId: string;
  readonly action: SupportedInstallationWebhookAction;
  readonly installation: {
    readonly id: bigint;
    readonly appId: bigint;
    readonly accountId: bigint;
    readonly accountLogin: string;
    readonly accountType: GitHubAccountType;
    readonly targetType: string;
    readonly repositorySelection?: string;
    readonly permissions?: Readonly<Record<string, string>>;
    readonly suspendedAt: Date | null;
  };
}

export type ProcessWebhookDeliveryResult =
  | {
      readonly deduplicated: true;
      readonly outcome: GitHubWebhookDeliveryOutcome;
    }
  | {
      readonly deduplicated: false;
      readonly outcome: GitHubWebhookDeliveryOutcome;
      readonly installation: GitHubInstallation | null;
    };

export interface GitHubWebhookRepository {
  findDeliveryById(deliveryId: string): Promise<GitHubWebhookDelivery | null>;
  recordIgnoredDelivery(params: {
    deliveryId: string;
    event: string;
    action: string | null;
    outcome: 'IGNORED_UNSUPPORTED_EVENT';
  }): Promise<ProcessWebhookDeliveryResult>;
  processInstallationEvent(
    params: ProcessInstallationWebhookEventParams,
  ): Promise<ProcessWebhookDeliveryResult>;
  prepareRepositoryWebhookSync(params: {
    deliveryId: string;
    githubInstallationId: bigint;
    expectedAppId: bigint;
    targetRepositoryIds: readonly bigint[];
  }): Promise<PrepareRepositoryWebhookSyncResult>;
  processRepositoryLifecycleEvent(
    params: ProcessRepositoryLifecycleWebhookParams,
  ): Promise<ProcessWebhookDeliveryResult>;
  recordRepositoryWebhookSyncFailure(
    params: RecordRepositoryWebhookSyncFailureParams,
  ): Promise<void>;
}

const GITHUB_WEBHOOK_ADVISORY_LOCK_NAMESPACE = 224001;

function isUniqueConstraintOnDeliveryId(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }

  const target = error.meta?.target;
  if (Array.isArray(target)) {
    return target.some((col) => String(col).includes('delivery_id'));
  }
  if (typeof target === 'string') {
    return target.includes('delivery_id');
  }
  return true;
}

async function acquireDeliveryLock(tx: Prisma.TransactionClient, deliveryId: string): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(
      ${GITHUB_WEBHOOK_ADVISORY_LOCK_NAMESPACE}::int4,
      hashtext(${deliveryId})
    )
  `;
}

function buildInstallationWebhookUpdateData(
  existing: GitHubInstallation,
  params: ProcessInstallationWebhookEventParams,
): Prisma.GitHubInstallationUpdateInput {
  const { action, installation } = params;
  const now = new Date();

  const metadataFields = {
    appId: installation.appId,
    accountId: installation.accountId,
    accountLogin: installation.accountLogin,
    accountType: installation.accountType,
    targetType: installation.targetType,
    ...(installation.repositorySelection !== undefined
      ? { repositorySelection: installation.repositorySelection }
      : {}),
    ...(installation.permissions !== undefined
      ? { permissions: { ...installation.permissions } }
      : {}),
  };

  switch (action) {
    case 'created': {
      if (existing.status === 'DISCONNECTED') {
        return {
          ...metadataFields,
          status: 'DISCONNECTED',
          suspendedAt: installation.suspendedAt,
        };
      }
      if (existing.status === 'UNINSTALLED') {
        return {
          ...metadataFields,
          status: 'UNINSTALLED',
        };
      }
      return installation.suspendedAt !== null
        ? {
            ...metadataFields,
            status: 'SUSPENDED',
            suspendedAt: installation.suspendedAt,
            disconnectedAt: null,
            uninstalledAt: null,
          }
        : {
            ...metadataFields,
            status: 'ACTIVE',
            suspendedAt: null,
            disconnectedAt: null,
            uninstalledAt: null,
          };
    }

    case 'suspend': {
      const nextSuspendedAt = installation.suspendedAt ?? existing.suspendedAt ?? now;
      if (existing.status === 'UNINSTALLED') {
        return {
          status: 'UNINSTALLED',
        };
      }
      if (existing.status === 'DISCONNECTED') {
        return {
          status: 'DISCONNECTED',
          suspendedAt: nextSuspendedAt,
        };
      }
      return {
        ...metadataFields,
        status: 'SUSPENDED',
        suspendedAt: nextSuspendedAt,
        disconnectedAt: null,
        uninstalledAt: null,
      };
    }

    case 'unsuspend': {
      if (existing.status === 'DISCONNECTED') {
        return {
          status: 'DISCONNECTED',
          suspendedAt: null,
        };
      }
      if (existing.status === 'UNINSTALLED') {
        return {
          status: 'UNINSTALLED',
        };
      }
      return {
        ...metadataFields,
        status: 'ACTIVE',
        suspendedAt: null,
        disconnectedAt: null,
        uninstalledAt: null,
      };
    }

    case 'deleted': {
      const nextStatus: GitHubInstallationStatus = 'UNINSTALLED';
      return {
        status: nextStatus,
        uninstalledAt: existing.uninstalledAt ?? now,
      };
    }
  }
}

async function resolveDuplicateDelivery(deliveryId: string): Promise<ProcessWebhookDeliveryResult | null> {
  const existing = await prisma.gitHubWebhookDelivery.findUnique({
    where: { deliveryId },
  });
  if (!existing) {
    return null;
  }
  return {
    deduplicated: true,
    outcome: existing.outcome,
  };
}

export const gitHubWebhookRepository: GitHubWebhookRepository = {
  async findDeliveryById(deliveryId: string): Promise<GitHubWebhookDelivery | null> {
    return prisma.gitHubWebhookDelivery.findUnique({
      where: { deliveryId },
    });
  },

  async recordIgnoredDelivery(params: {
    deliveryId: string;
    event: string;
    action: string | null;
    outcome: 'IGNORED_UNSUPPORTED_EVENT';
  }): Promise<ProcessWebhookDeliveryResult> {
    try {
      return await prisma.$transaction(async (tx) => {
        await acquireDeliveryLock(tx, params.deliveryId);

        const existing = await tx.gitHubWebhookDelivery.findUnique({
          where: { deliveryId: params.deliveryId },
        });
        if (existing) {
          return {
            deduplicated: true,
            outcome: existing.outcome,
          };
        }

        await tx.gitHubWebhookDelivery.create({
          data: {
            deliveryId: params.deliveryId,
            event: params.event,
            action: params.action,
            githubInstallationId: null,
            outcome: params.outcome,
          },
        });

        return {
          deduplicated: false,
          outcome: params.outcome,
          installation: null,
        };
      });
    } catch (error) {
      if (isUniqueConstraintOnDeliveryId(error)) {
        const duplicate = await resolveDuplicateDelivery(params.deliveryId);
        if (duplicate) {
          return duplicate;
        }
      }
      throw error;
    }
  },

  async processInstallationEvent(
    params: ProcessInstallationWebhookEventParams,
  ): Promise<ProcessWebhookDeliveryResult> {
    try {
      return await prisma.$transaction(async (tx) => {
        await acquireDeliveryLock(tx, params.deliveryId);

        const existingDelivery = await tx.gitHubWebhookDelivery.findUnique({
          where: { deliveryId: params.deliveryId },
        });
        if (existingDelivery) {
          return {
            deduplicated: true,
            outcome: existingDelivery.outcome,
          };
        }

        const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM github_installations
          WHERE github_installation_id = ${params.installation.id}
          FOR UPDATE
        `;

        const lockedRow = lockedRows[0];
        if (!lockedRow) {
          await tx.gitHubWebhookDelivery.create({
            data: {
              deliveryId: params.deliveryId,
              event: 'installation',
              action: params.action,
              githubInstallationId: params.installation.id,
              outcome: 'IGNORED_UNKNOWN_INSTALLATION',
            },
          });

          return {
            deduplicated: false,
            outcome: 'IGNORED_UNKNOWN_INSTALLATION',
            installation: null,
          };
        }

        const existingInstallation = await tx.gitHubInstallation.findUniqueOrThrow({
          where: { id: lockedRow.id },
        });

        if (params.action === 'deleted') {
          await projectGitHubRepositoryRepository.deleteByInstallationDbIdInTx(
            tx,
            existingInstallation.id,
          );
          await tx.projectGitHubInstallation.deleteMany({
            where: { githubInstallationId: existingInstallation.id },
          });
        }

        const updatedInstallation = await tx.gitHubInstallation.update({
          where: { id: existingInstallation.id },
          data: buildInstallationWebhookUpdateData(existingInstallation, params),
        });

        if (params.action !== 'deleted') {
          await projectGitHubRepositoryRepository.syncLifecycleForInstallationInTx(
            tx,
            updatedInstallation.id,
            updatedInstallation.status,
          );
        }

        await tx.gitHubWebhookDelivery.create({
          data: {
            deliveryId: params.deliveryId,
            event: 'installation',
            action: params.action,
            githubInstallationId: params.installation.id,
            outcome: 'PROCESSED',
          },
        });

        return {
          deduplicated: false,
          outcome: 'PROCESSED',
          installation: updatedInstallation,
        };
      });
    } catch (error) {
      if (isUniqueConstraintOnDeliveryId(error)) {
        const duplicate = await resolveDuplicateDelivery(params.deliveryId);
        if (duplicate) {
          return duplicate;
        }
      }
      throw error;
    }
  },

  async prepareRepositoryWebhookSync(params: {
    deliveryId: string;
    githubInstallationId: bigint;
    expectedAppId: bigint;
    targetRepositoryIds: readonly bigint[];
  }): Promise<PrepareRepositoryWebhookSyncResult> {
    const existingDelivery = await prisma.gitHubWebhookDelivery.findUnique({
      where: { deliveryId: params.deliveryId },
    });
    if (existingDelivery) {
      return {
        status: 'deduplicated',
        outcome: existingDelivery.outcome,
      };
    }

    const installation = await prisma.gitHubInstallation.findUnique({
      where: { githubInstallationId: params.githubInstallationId },
      select: {
        id: true,
        appId: true,
        status: true,
        connectedByUserId: true,
      },
    });

    if (!installation) {
      return { status: 'ignored_unknown' };
    }

    if (installation.appId !== params.expectedAppId) {
      throw new GitHubWebhookAppMismatchError();
    }

    if (params.targetRepositoryIds.length === 0) {
      return {
        status: 'ready',
        installationId: installation.id,
        installationStatus: installation.status,
        connectedByUserId: installation.connectedByUserId,
        matchedSelections: [],
      };
    }

    const matchedRows = await prisma.projectGitHubRepository.findMany({
      where: {
        githubInstallationId: params.githubInstallationId,
        githubRepositoryId: { in: [...params.targetRepositoryIds] },
        projectGitHubInstallation: {
          githubInstallationId: installation.id,
        },
      },
      select: {
        id: true,
        projectId: true,
        githubRepositoryId: true,
        syncStatus: true,
        lastSyncedAt: true,
      },
    });

    return {
      status: 'ready',
      installationId: installation.id,
      installationStatus: installation.status,
      connectedByUserId: installation.connectedByUserId,
      matchedSelections: matchedRows,
    };
  },

  async processRepositoryLifecycleEvent(
    params: ProcessRepositoryLifecycleWebhookParams,
  ): Promise<ProcessWebhookDeliveryResult> {
    try {
      return await prisma.$transaction(async (tx) => {
        await acquireDeliveryLock(tx, params.deliveryId);

        const existingDelivery = await tx.gitHubWebhookDelivery.findUnique({
          where: { deliveryId: params.deliveryId },
        });
        if (existingDelivery) {
          return {
            deduplicated: true,
            outcome: existingDelivery.outcome,
          };
        }

        const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM github_installations
          WHERE github_installation_id = ${params.githubInstallationId}
          FOR UPDATE
        `;

        const lockedRow = lockedRows[0];
        if (!lockedRow) {
          await tx.gitHubWebhookDelivery.create({
            data: {
              deliveryId: params.deliveryId,
              event: params.event,
              action: params.action,
              githubInstallationId: params.githubInstallationId,
              outcome: 'IGNORED_UNKNOWN_INSTALLATION',
            },
          });

          return {
            deduplicated: false,
            outcome: 'IGNORED_UNKNOWN_INSTALLATION',
            installation: null,
          };
        }

        const existingInstallation = await tx.gitHubInstallation.findUniqueOrThrow({
          where: { id: lockedRow.id },
        });

        if (existingInstallation.appId !== params.expectedAppId) {
          throw new GitHubWebhookAppMismatchError();
        }

        if (params.payload.mode === 'deleted') {
          if (existingInstallation.status !== 'UNINSTALLED') {
            const lockedRepoRows = await tx.$queryRaw<
              Array<{ id: string; last_synced_at: Date | null }>
            >`
              SELECT id, last_synced_at
              FROM project_github_repositories
              WHERE project_github_installation_id IN (
                SELECT id
                FROM project_github_installations
                WHERE github_installation_id = ${existingInstallation.id}::uuid
              )
                AND github_installation_id = ${existingInstallation.githubInstallationId}
                AND github_repository_id = ${params.payload.repositoryId}
              FOR UPDATE
            `;

            for (const row of lockedRepoRows) {
              const nextSyncAt = nextMonotonicSyncTimestamp(row.last_synced_at);
              await tx.projectGitHubRepository.update({
                where: { id: row.id },
                data: {
                  syncStatus: 'DELETED',
                  lastSyncedAt: nextSyncAt,
                  syncOperationState: 'SUCCEEDED',
                  syncOperationId: null,
                  lastSyncAttemptAt: nextSyncAt,
                  lastSyncSucceededAt: nextSyncAt,
                  lastSyncErrorCode: null,
                  syncRetryable: false,
                  lastSyncAttemptCount: 1,
                },
              });
            }
          }
        } else if (existingInstallation.status === 'ACTIVE') {
          for (const repoUpdate of params.payload.updates) {
            const lockedRepoRows = await tx.$queryRaw<
              Array<{
                id: string;
                sync_status: ProjectGitHubRepositorySyncStatus;
                last_synced_at: Date | null;
              }>
            >`
              SELECT id, sync_status, last_synced_at
              FROM project_github_repositories
              WHERE project_github_installation_id IN (
                SELECT id
                FROM project_github_installations
                WHERE github_installation_id = ${existingInstallation.id}::uuid
              )
                AND github_installation_id = ${existingInstallation.githubInstallationId}
                AND github_repository_id = ${repoUpdate.repositoryId}
              FOR UPDATE
            `;

            for (const row of lockedRepoRows) {
              if (row.sync_status === 'DELETED') {
                continue;
              }

              const rowMs =
                row.last_synced_at instanceof Date && !Number.isNaN(row.last_synced_at.getTime())
                  ? row.last_synced_at.getTime()
                  : null;
              const expectedMs = repoUpdate.expectedLastSyncedAtByRowId[row.id];
              if (expectedMs !== undefined && rowMs !== expectedMs) {
                // Skip if a newer manual sync or selection updated this row during in-flight discovery
                continue;
              }

              const nextSyncAt = nextMonotonicSyncTimestamp(row.last_synced_at);
              const attemptCount = Math.max(1, repoUpdate.attemptCount ?? 1);
              const syncSuccessFields = {
                syncOperationState: 'SUCCEEDED' as const,
                syncOperationId: null,
                lastSyncAttemptAt: nextSyncAt,
                lastSyncSucceededAt: nextSyncAt,
                lastSyncErrorCode: null,
                syncRetryable: false,
                lastSyncAttemptCount: attemptCount,
              };

              if (repoUpdate.state.kind === 'absent') {
                await tx.projectGitHubRepository.update({
                  where: { id: row.id },
                  data: {
                    syncStatus: 'INACCESSIBLE',
                    lastSyncedAt: nextSyncAt,
                    ...syncSuccessFields,
                  },
                });
              } else {
                const verified = repoUpdate.state.repository;
                const derivedStatus: ProjectGitHubRepositorySyncStatus = verified.disabled
                  ? 'DISABLED'
                  : verified.archived
                    ? 'ARCHIVED'
                    : 'ACTIVE';

                await tx.projectGitHubRepository.update({
                  where: { id: row.id },
                  data: {
                    githubInstallationId: existingInstallation.githubInstallationId,
                    githubRepositoryId: verified.id,
                    ownerLogin: verified.ownerLogin,
                    ownerType: verified.ownerType,
                    name: verified.name,
                    fullName: verified.fullName,
                    description: verified.description,
                    isPrivate: verified.isPrivate,
                    defaultBranch: verified.defaultBranch,
                    htmlUrl: verified.htmlUrl,
                    archived: verified.archived,
                    disabled: verified.disabled,
                    syncStatus: derivedStatus,
                    lastSyncedAt: nextSyncAt,
                    ...syncSuccessFields,
                  },
                });
              }
            }
          }
        }

        await tx.gitHubWebhookDelivery.create({
          data: {
            deliveryId: params.deliveryId,
            event: params.event,
            action: params.action,
            githubInstallationId: params.githubInstallationId,
            outcome: 'PROCESSED',
          },
        });

        return {
          deduplicated: false,
          outcome: 'PROCESSED',
          installation: existingInstallation,
        };
      });
    } catch (error) {
      if (isUniqueConstraintOnDeliveryId(error)) {
        const duplicate = await resolveDuplicateDelivery(params.deliveryId);
        if (duplicate) {
          return duplicate;
        }
      }
      throw error;
    }
  },

  async recordRepositoryWebhookSyncFailure(
    params: RecordRepositoryWebhookSyncFailureParams,
  ): Promise<void> {
    await prisma.$transaction(async (tx) => {
      const lockedInstallations = await tx.$queryRaw<
        Array<{ id: string; app_id: bigint; status: GitHubInstallationStatus }>
      >`
        SELECT id, app_id, status
        FROM github_installations
        WHERE github_installation_id = ${params.githubInstallationId}
        FOR UPDATE
      `;

      const inst = lockedInstallations[0];
      if (!inst || inst.app_id !== params.expectedAppId || inst.status !== 'ACTIVE') {
        return;
      }

      const lockedRepoRows = await tx.$queryRaw<
        Array<{
          id: string;
          sync_status: ProjectGitHubRepositorySyncStatus;
          sync_operation_state: ProjectGitHubRepositorySyncOperationState;
          last_sync_attempt_at: Date | null;
          last_synced_at: Date | null;
        }>
      >`
        SELECT id, sync_status, sync_operation_state, last_sync_attempt_at, last_synced_at
        FROM project_github_repositories
        WHERE project_github_installation_id IN (
          SELECT id
          FROM project_github_installations
          WHERE github_installation_id = ${inst.id}::uuid
        )
          AND github_installation_id = ${params.githubInstallationId}
          AND github_repository_id = ${params.repositoryId}
        FOR UPDATE
      `;

      const nowMs = Date.now();
      const failedAt = new Date(nowMs);
      for (const row of lockedRepoRows) {
        if (row.sync_status === 'DELETED') {
          continue;
        }

        if (
          row.sync_operation_state === 'IN_PROGRESS' &&
          !isSyncInProgressStale(row.last_sync_attempt_at, nowMs)
        ) {
          // Preserve an active non-stale manual IN_PROGRESS lease held by another operation
          continue;
        }

        const rowMs =
          row.last_synced_at instanceof Date && !Number.isNaN(row.last_synced_at.getTime())
            ? row.last_synced_at.getTime()
            : null;
        const expectedMs = params.expectedLastSyncedAtByRowId[row.id];
        if (expectedMs !== undefined && rowMs !== expectedMs) {
          continue;
        }

        await tx.projectGitHubRepository.update({
          where: { id: row.id },
          data: {
            syncOperationState: 'FAILED',
            syncOperationId: null,
            lastSyncAttemptAt: failedAt,
            lastSyncFailedAt: failedAt,
            lastSyncErrorCode: params.errorCode,
            syncRetryable: params.retryable && row.sync_status !== 'INSTALLATION_INACTIVE',
            lastSyncAttemptCount: Math.max(1, params.attemptCount),
          },
        });
      }
    });
  },
};

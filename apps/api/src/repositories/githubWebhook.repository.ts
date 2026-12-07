import {
  type GitHubAccountType,
  type GitHubInstallation,
  type GitHubInstallationStatus,
  type GitHubWebhookDelivery,
  type GitHubWebhookDeliveryOutcome,
  Prisma,
} from '@prisma/client';
import { prisma } from './prisma.js';
import { projectGitHubRepositoryRepository } from './projectGitHubRepository.repository.js';

export type SupportedInstallationWebhookAction = 'created' | 'suspend' | 'unsuspend' | 'deleted';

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
};

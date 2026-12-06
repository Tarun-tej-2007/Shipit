import {
  type GitHubAccountType,
  type GitHubInstallation,
  type GitHubInstallationStatus,
  Prisma,
} from '@prisma/client';
import { GitHubInstallationConflictError } from '../integrations/github/github.errors.js';
import { prisma } from './prisma.js';

export interface PersistVerifiedGitHubInstallationParams {
  readonly githubInstallationId: bigint;
  readonly appId: bigint;
  readonly accountId: bigint;
  readonly accountLogin: string;
  readonly accountType: GitHubAccountType;
  readonly targetType: string;
  readonly repositorySelection: string;
  readonly permissions: Readonly<Record<string, string>>;
  readonly connectedByUserId: string;
  readonly connectedGithubUserId: bigint;
  readonly connectedGithubLogin: string;
  readonly suspendedAt: Date | null;
}

export interface UpdateGitHubInstallationLifecycleParams {
  readonly status: GitHubInstallationStatus;
  readonly suspendedAt?: Date | null;
  readonly disconnectedAt?: Date | null;
  readonly uninstalledAt?: Date | null;
}

export interface GitHubInstallationRepository {
  upsertVerifiedInstallation(
    params: PersistVerifiedGitHubInstallationParams,
  ): Promise<GitHubInstallation>;
  findById(id: string): Promise<GitHubInstallation | null>;
  findByGitHubInstallationId(githubInstallationId: bigint): Promise<GitHubInstallation | null>;
  findByUserId(userId: string): Promise<GitHubInstallation[]>;
  updateLifecycle(
    id: string,
    params: UpdateGitHubInstallationLifecycleParams,
  ): Promise<GitHubInstallation>;
}

interface LockedInstallationOwnerRow {
  id: string;
  connected_by_user_id: string;
}

const GITHUB_INSTALLATION_ADVISORY_LOCK_NAMESPACE = 223201;

function isUniqueConstraintErrorOnGitHubInstallationId(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }

  const target = error.meta?.target;
  if (Array.isArray(target)) {
    return target.some((col) => String(col).includes('github_installation_id'));
  }
  if (typeof target === 'string') {
    return target.includes('github_installation_id');
  }

  return true;
}

async function lockInstallationByGitHubId(
  tx: Prisma.TransactionClient,
  githubInstallationId: bigint,
): Promise<LockedInstallationOwnerRow | null> {
  const rows = await tx.$queryRaw<LockedInstallationOwnerRow[]>`
    SELECT id, connected_by_user_id
    FROM github_installations
    WHERE github_installation_id = ${githubInstallationId}
    FOR UPDATE
  `;

  return rows[0] ?? null;
}

async function executeVerifiedUpsertTx(
  params: PersistVerifiedGitHubInstallationParams,
): Promise<GitHubInstallation> {
  return prisma.$transaction(async (tx) => {
    // Transaction-scoped advisory lock serializes concurrent first-time callbacks for the same
    // githubInstallationId while releasing automatically on commit or rollback.
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(
        ${GITHUB_INSTALLATION_ADVISORY_LOCK_NAMESPACE}::int4,
        hashtext(${params.githubInstallationId.toString()})
      )
    `;

    const existing = await lockInstallationByGitHubId(tx, params.githubInstallationId);
    const derivedStatus: GitHubInstallationStatus =
      params.suspendedAt === null ? 'ACTIVE' : 'SUSPENDED';

    const verifiedFields = {
      appId: params.appId,
      accountId: params.accountId,
      accountLogin: params.accountLogin,
      accountType: params.accountType,
      targetType: params.targetType,
      repositorySelection: params.repositorySelection,
      permissions: { ...params.permissions },
      status: derivedStatus,
      connectedGithubUserId: params.connectedGithubUserId,
      connectedGithubLogin: params.connectedGithubLogin,
      suspendedAt: params.suspendedAt,
      disconnectedAt: null,
      uninstalledAt: null,
    };

    if (existing) {
      if (existing.connected_by_user_id !== params.connectedByUserId) {
        throw new GitHubInstallationConflictError();
      }

      return tx.gitHubInstallation.update({
        where: { id: existing.id },
        data: verifiedFields,
      });
    }

    return tx.gitHubInstallation.create({
      data: {
        ...verifiedFields,
        githubInstallationId: params.githubInstallationId,
        connectedByUserId: params.connectedByUserId,
      },
    });
  });
}

export const gitHubInstallationRepository: GitHubInstallationRepository = {
  async upsertVerifiedInstallation(
    params: PersistVerifiedGitHubInstallationParams,
  ): Promise<GitHubInstallation> {
    try {
      return await executeVerifiedUpsertTx(params);
    } catch (error) {
      // Explicit conflict resolution if a unique constraint race still occurs across transactions
      if (isUniqueConstraintErrorOnGitHubInstallationId(error)) {
        return executeVerifiedUpsertTx(params);
      }

      throw error;
    }
  },

  async findById(id: string): Promise<GitHubInstallation | null> {
    return prisma.gitHubInstallation.findUnique({
      where: { id },
    });
  },

  async findByGitHubInstallationId(
    githubInstallationId: bigint,
  ): Promise<GitHubInstallation | null> {
    return prisma.gitHubInstallation.findUnique({
      where: { githubInstallationId },
    });
  },

  async findByUserId(userId: string): Promise<GitHubInstallation[]> {
    return prisma.gitHubInstallation.findMany({
      where: { connectedByUserId: userId },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    });
  },

  async updateLifecycle(
    id: string,
    params: UpdateGitHubInstallationLifecycleParams,
  ): Promise<GitHubInstallation> {
    return prisma.gitHubInstallation.update({
      where: { id },
      data: {
        status: params.status,
        ...(params.suspendedAt !== undefined ? { suspendedAt: params.suspendedAt } : {}),
        ...(params.disconnectedAt !== undefined ? { disconnectedAt: params.disconnectedAt } : {}),
        ...(params.uninstalledAt !== undefined ? { uninstalledAt: params.uninstalledAt } : {}),
      },
    });
  },
};

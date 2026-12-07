import {
  type GitHubAccountType,
  type GitHubInstallationStatus,
  Prisma,
  type ProjectGitHubRepository,
  type ProjectGitHubRepositorySyncStatus,
} from '@prisma/client';
import { ConflictError, NotFoundError } from '../utils/errors.js';
import { prisma } from './prisma.js';
import { lockActiveProjectAndAssertManagePermission } from './projectGitHubInstallation.repository.js';

export interface LinkedProjectInstallationContext {
  readonly linkId: string;
  readonly installationDbId: string;
  readonly githubInstallationId: bigint;
  readonly connectedByUserId: string;
  readonly status: GitHubInstallationStatus;
}

export interface VerifiedProjectGitHubRepositoryInput {
  readonly githubInstallationId: bigint;
  readonly githubRepositoryId: bigint;
  readonly ownerLogin: string;
  readonly ownerType: GitHubAccountType;
  readonly name: string;
  readonly fullName: string;
  readonly description: string | null;
  readonly isPrivate: boolean;
  readonly defaultBranch: string;
  readonly htmlUrl: string;
  readonly archived: boolean;
  readonly disabled: boolean;
  readonly syncStatus: ProjectGitHubRepositorySyncStatus;
}

export interface SelectProjectGitHubRepositoryTxParams {
  readonly projectId: string;
  readonly actorUserId: string;
  readonly expectedLinkId: string;
  readonly expectedInstallationDbId: string;
  readonly repository: VerifiedProjectGitHubRepositoryInput;
}

export type SyncRepositoryUpdatePayload =
  | {
      readonly mode: 'synced';
      readonly repository: VerifiedProjectGitHubRepositoryInput;
    }
  | {
      readonly mode: 'inaccessible';
    };

export interface SyncProjectGitHubRepositoryTxParams {
  readonly projectId: string;
  readonly actorUserId: string;
  readonly expectedRepoRowId: string;
  readonly expectedLinkId: string;
  readonly expectedInstallationDbId: string;
  readonly expectedGithubInstallationId: bigint;
  readonly expectedGithubRepositoryId: bigint;
  readonly update: SyncRepositoryUpdatePayload;
}

export interface ProjectGitHubRepositorySyncContext {
  readonly link: LinkedProjectInstallationContext | null;
  readonly selectedRepository: ProjectGitHubRepository | null;
}

export interface ProjectGitHubRepositoryRepository {
  findByProjectId(projectId: string): Promise<ProjectGitHubRepository | null>;
  findLinkedInstallationContext(projectId: string): Promise<LinkedProjectInstallationContext | null>;
  findSyncContext(projectId: string): Promise<ProjectGitHubRepositorySyncContext>;
  selectRepositorySafely(
    params: SelectProjectGitHubRepositoryTxParams,
  ): Promise<ProjectGitHubRepository>;
  selectRepositoryInTx(
    tx: Prisma.TransactionClient,
    params: SelectProjectGitHubRepositoryTxParams,
  ): Promise<ProjectGitHubRepository>;
  syncRepositorySafely(
    params: SyncProjectGitHubRepositoryTxParams,
  ): Promise<ProjectGitHubRepository>;
  syncRepositoryInTx(
    tx: Prisma.TransactionClient,
    params: SyncProjectGitHubRepositoryTxParams,
  ): Promise<ProjectGitHubRepository>;
  clearSelectionByProjectId(projectId: string, actorUserId: string): Promise<void>;
  deleteByProjectIdInTx(tx: Prisma.TransactionClient, projectId: string): Promise<number>;
  deleteByInstallationDbIdInTx(
    tx: Prisma.TransactionClient,
    installationDbId: string,
  ): Promise<number>;
  syncLifecycleForInstallationInTx(
    tx: Prisma.TransactionClient,
    installationDbId: string,
    installationStatus: GitHubInstallationStatus,
  ): Promise<void>;
}

interface LockedInstallationRow {
  id: string;
  github_installation_id: bigint;
  connected_by_user_id: string;
  status: GitHubInstallationStatus;
}

interface LockedProjectLinkRow {
  id: string;
  github_installation_id: string;
}

function isRetryableSerializationOrUniqueError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) {
    return false;
  }

  if (error.code === 'P2002') {
    const target = error.meta?.target;
    if (Array.isArray(target)) {
      return target.some((col) => String(col).includes('project_id'));
    }
    if (typeof target === 'string') {
      return target.includes('project_id');
    }
    return true;
  }

  return error.code === 'P2034';
}

interface LockedProjectRepoRow {
  id: string;
  project_github_installation_id: string;
  github_installation_id: bigint;
  github_repository_id: bigint;
  last_synced_at: Date | null;
}

/**
 * Produces a monotonic TIMESTAMP(3)-compatible millisecond Date strictly greater than
 * any prior sync timestamp so back-to-back updates within the same millisecond remain ordered.
 */
export function nextMonotonicSyncTimestamp(previous?: Date | null): Date {
  const nowMs = Date.now();
  if (!(previous instanceof Date) || Number.isNaN(previous.getTime())) {
    return new Date(nowMs);
  }
  return new Date(Math.max(nowMs, previous.getTime() + 1));
}

async function lockAndValidateLinkedInstallationInTx(
  tx: Prisma.TransactionClient,
  params: {
    readonly projectId: string;
    readonly actorUserId: string;
    readonly expectedLinkId: string;
    readonly expectedInstallationDbId: string;
    readonly expectedGithubInstallationId: bigint;
    readonly inactiveMessage: string;
    readonly unlinkedMessage: string;
    readonly changedMessage: string;
  },
): Promise<LockedProjectLinkRow> {
  // Lock project row first (consistent lock root) and verify active + github:manage permission
  await lockActiveProjectAndAssertManagePermission(tx, params.projectId, params.actorUserId);

  // Inspect link before acquiring installation lock so lock ordering never deadlocks
  // against webhook transactions that lock github_installations before project links.
  const currentLink = await tx.projectGitHubInstallation.findUnique({
    where: { projectId: params.projectId },
    select: { id: true, githubInstallationId: true },
  });

  if (!currentLink) {
    throw new ConflictError(params.unlinkedMessage, 'PROJECT_GITHUB_INSTALLATION_NOT_LINKED');
  }

  if (
    currentLink.id !== params.expectedLinkId ||
    currentLink.githubInstallationId !== params.expectedInstallationDbId
  ) {
    throw new ConflictError(params.changedMessage, 'PROJECT_GITHUB_INSTALLATION_CHANGED');
  }

  // Lock installation row and revalidate ownership + ACTIVE status
  const installationRows = await tx.$queryRaw<LockedInstallationRow[]>`
    SELECT id, github_installation_id, connected_by_user_id, status
    FROM github_installations
    WHERE id = ${params.expectedInstallationDbId}::uuid
    FOR UPDATE
  `;

  const installation = installationRows[0];
  if (!installation || installation.connected_by_user_id !== params.actorUserId) {
    throw new NotFoundError('GitHub installation not found', 'GITHUB_INSTALLATION_NOT_FOUND');
  }

  if (installation.status !== 'ACTIVE') {
    throw new ConflictError(params.inactiveMessage, 'GITHUB_INSTALLATION_NOT_ACTIVE');
  }

  if (installation.github_installation_id !== params.expectedGithubInstallationId) {
    throw new ConflictError(
      'Verified repository does not match the project linked GitHub installation',
      'PROJECT_GITHUB_INSTALLATION_CHANGED',
    );
  }

  // Lock the link row now that both project & installation locks are held
  const lockedLinkRows = await tx.$queryRaw<LockedProjectLinkRow[]>`
    SELECT id, github_installation_id
    FROM project_github_installations
    WHERE project_id = ${params.projectId}::uuid
    FOR UPDATE
  `;

  const lockedLink = lockedLinkRows[0];
  if (!lockedLink) {
    throw new ConflictError(params.unlinkedMessage, 'PROJECT_GITHUB_INSTALLATION_NOT_LINKED');
  }

  if (
    lockedLink.id !== params.expectedLinkId ||
    lockedLink.github_installation_id !== params.expectedInstallationDbId
  ) {
    throw new ConflictError(params.changedMessage, 'PROJECT_GITHUB_INSTALLATION_CHANGED');
  }

  return lockedLink;
}

async function persistSelectionInTx(
  tx: Prisma.TransactionClient,
  params: SelectProjectGitHubRepositoryTxParams,
): Promise<ProjectGitHubRepository> {
  const lockedLink = await lockAndValidateLinkedInstallationInTx(tx, {
    projectId: params.projectId,
    actorUserId: params.actorUserId,
    expectedLinkId: params.expectedLinkId,
    expectedInstallationDbId: params.expectedInstallationDbId,
    expectedGithubInstallationId: params.repository.githubInstallationId,
    inactiveMessage: 'Only ACTIVE GitHub installations support selecting a repository',
    unlinkedMessage: 'Project must have a linked GitHub installation before selecting a repository',
    changedMessage: 'Project GitHub installation changed during repository selection; please retry',
  });

  const existingRepo = await tx.projectGitHubRepository.findUnique({
    where: { projectId: params.projectId },
    select: { lastSyncedAt: true },
  });

  // Persist or replace verified repository selection atomically
  const now = nextMonotonicSyncTimestamp(existingRepo?.lastSyncedAt);
  const persistedFields = {
    projectGitHubInstallationId: lockedLink.id,
    githubInstallationId: params.repository.githubInstallationId,
    githubRepositoryId: params.repository.githubRepositoryId,
    ownerLogin: params.repository.ownerLogin,
    ownerType: params.repository.ownerType,
    name: params.repository.name,
    fullName: params.repository.fullName,
    description: params.repository.description,
    isPrivate: params.repository.isPrivate,
    defaultBranch: params.repository.defaultBranch,
    htmlUrl: params.repository.htmlUrl,
    archived: params.repository.archived,
    disabled: params.repository.disabled,
    syncStatus: params.repository.syncStatus,
    lastSyncedAt: now,
    selectedByUserId: params.actorUserId,
  };

  return tx.projectGitHubRepository.upsert({
    where: { projectId: params.projectId },
    create: {
      projectId: params.projectId,
      ...persistedFields,
    },
    update: persistedFields,
  });
}

async function persistSyncInTx(
  tx: Prisma.TransactionClient,
  params: SyncProjectGitHubRepositoryTxParams,
): Promise<ProjectGitHubRepository> {
  const lockedLink = await lockAndValidateLinkedInstallationInTx(tx, {
    projectId: params.projectId,
    actorUserId: params.actorUserId,
    expectedLinkId: params.expectedLinkId,
    expectedInstallationDbId: params.expectedInstallationDbId,
    expectedGithubInstallationId: params.expectedGithubInstallationId,
    inactiveMessage: 'Only ACTIVE GitHub installations support synchronizing repository metadata',
    unlinkedMessage:
      'Project must have a linked GitHub installation before synchronizing repository metadata',
    changedMessage:
      'Project GitHub installation changed during repository synchronization; please retry',
  });

  // Lock & revalidate the selected repository row
  const lockedRepoRows = await tx.$queryRaw<LockedProjectRepoRow[]>`
    SELECT id, project_github_installation_id, github_installation_id, github_repository_id, last_synced_at
    FROM project_github_repositories
    WHERE project_id = ${params.projectId}::uuid
    FOR UPDATE
  `;

  const lockedRepo = lockedRepoRows[0];
  if (!lockedRepo) {
    throw new ConflictError(
      'Project GitHub repository selection was removed before synchronization completed',
      'PROJECT_GITHUB_REPOSITORY_NOT_SELECTED',
    );
  }

  if (
    lockedRepo.id !== params.expectedRepoRowId ||
    lockedRepo.project_github_installation_id !== lockedLink.id ||
    lockedRepo.github_installation_id !== params.expectedGithubInstallationId ||
    lockedRepo.github_repository_id !== params.expectedGithubRepositoryId
  ) {
    throw new ConflictError(
      'Project GitHub repository selection changed during synchronization; please retry',
      'PROJECT_GITHUB_REPOSITORY_CHANGED',
    );
  }

  const now = nextMonotonicSyncTimestamp(lockedRepo.last_synced_at);
  if (params.update.mode === 'inaccessible') {
    return tx.projectGitHubRepository.update({
      where: { id: lockedRepo.id },
      data: {
        syncStatus: 'INACCESSIBLE',
        lastSyncedAt: now,
      },
    });
  }

  const verified = params.update.repository;
  return tx.projectGitHubRepository.update({
    where: { id: lockedRepo.id },
    data: {
      githubInstallationId: verified.githubInstallationId,
      githubRepositoryId: verified.githubRepositoryId,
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
      syncStatus: verified.syncStatus,
      lastSyncedAt: now,
    },
  });
}

export const projectGitHubRepositoryRepository: ProjectGitHubRepositoryRepository = {
  async findByProjectId(projectId: string): Promise<ProjectGitHubRepository | null> {
    return prisma.projectGitHubRepository.findUnique({
      where: { projectId },
    });
  },

  async findLinkedInstallationContext(
    projectId: string,
  ): Promise<LinkedProjectInstallationContext | null> {
    const link = await prisma.projectGitHubInstallation.findUnique({
      where: { projectId },
      select: {
        id: true,
        githubInstallationId: true,
        githubInstallation: {
          select: {
            githubInstallationId: true,
            connectedByUserId: true,
            status: true,
          },
        },
      },
    });

    if (!link) {
      return null;
    }

    return {
      linkId: link.id,
      installationDbId: link.githubInstallationId,
      githubInstallationId: link.githubInstallation.githubInstallationId,
      connectedByUserId: link.githubInstallation.connectedByUserId,
      status: link.githubInstallation.status,
    };
  },

  async findSyncContext(projectId: string): Promise<ProjectGitHubRepositorySyncContext> {
    const [link, selectedRepository] = await Promise.all([
      this.findLinkedInstallationContext(projectId),
      this.findByProjectId(projectId),
    ]);
    return { link, selectedRepository };
  },

  async selectRepositoryInTx(
    tx: Prisma.TransactionClient,
    params: SelectProjectGitHubRepositoryTxParams,
  ): Promise<ProjectGitHubRepository> {
    return persistSelectionInTx(tx, params);
  },

  async selectRepositorySafely(
    params: SelectProjectGitHubRepositoryTxParams,
  ): Promise<ProjectGitHubRepository> {
    try {
      return await prisma.$transaction((tx) => persistSelectionInTx(tx, params));
    } catch (error) {
      if (isRetryableSerializationOrUniqueError(error)) {
        return prisma.$transaction((tx) => persistSelectionInTx(tx, params));
      }
      throw error;
    }
  },

  async syncRepositoryInTx(
    tx: Prisma.TransactionClient,
    params: SyncProjectGitHubRepositoryTxParams,
  ): Promise<ProjectGitHubRepository> {
    return persistSyncInTx(tx, params);
  },

  async syncRepositorySafely(
    params: SyncProjectGitHubRepositoryTxParams,
  ): Promise<ProjectGitHubRepository> {
    try {
      return await prisma.$transaction((tx) => persistSyncInTx(tx, params));
    } catch (error) {
      if (isRetryableSerializationOrUniqueError(error)) {
        return prisma.$transaction((tx) => persistSyncInTx(tx, params));
      }
      throw error;
    }
  },

  async clearSelectionByProjectId(projectId: string, actorUserId: string): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await lockActiveProjectAndAssertManagePermission(tx, projectId, actorUserId);
      await tx.projectGitHubRepository.deleteMany({
        where: { projectId },
      });
    });
  },

  async deleteByProjectIdInTx(tx: Prisma.TransactionClient, projectId: string): Promise<number> {
    const result = await tx.projectGitHubRepository.deleteMany({
      where: { projectId },
    });
    return result.count;
  },

  async deleteByInstallationDbIdInTx(
    tx: Prisma.TransactionClient,
    installationDbId: string,
  ): Promise<number> {
    const result = await tx.projectGitHubRepository.deleteMany({
      where: {
        projectGitHubInstallation: {
          githubInstallationId: installationDbId,
        },
      },
    });
    return result.count;
  },

  async syncLifecycleForInstallationInTx(
    tx: Prisma.TransactionClient,
    installationDbId: string,
    installationStatus: GitHubInstallationStatus,
  ): Promise<void> {
    const scopeWhere = {
      projectGitHubInstallation: {
        githubInstallationId: installationDbId,
      },
    };

    if (installationStatus === 'ACTIVE') {
      await tx.projectGitHubRepository.updateMany({
        where: {
          ...scopeWhere,
          syncStatus: 'INSTALLATION_INACTIVE',
          disabled: true,
        },
        data: { syncStatus: 'DISABLED' },
      });

      await tx.projectGitHubRepository.updateMany({
        where: {
          ...scopeWhere,
          syncStatus: 'INSTALLATION_INACTIVE',
          disabled: false,
          archived: true,
        },
        data: { syncStatus: 'ARCHIVED' },
      });

      await tx.projectGitHubRepository.updateMany({
        where: {
          ...scopeWhere,
          syncStatus: 'INSTALLATION_INACTIVE',
          disabled: false,
          archived: false,
        },
        data: { syncStatus: 'ACTIVE' },
      });
      return;
    }

    await tx.projectGitHubRepository.updateMany({
      where: {
        ...scopeWhere,
        syncStatus: {
          in: ['ACTIVE', 'ARCHIVED', 'DISABLED'],
        },
      },
      data: {
        syncStatus: 'INSTALLATION_INACTIVE',
      },
    });
  },
};

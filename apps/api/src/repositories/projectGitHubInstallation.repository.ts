import {
  type GitHubInstallation,
  type GitHubInstallationStatus,
  Prisma,
  type ProjectGitHubInstallation,
} from '@prisma/client';
import { authorizationService, type ProjectPermission } from '../services/authorization.service.js';
import { ConflictError, NotFoundError } from '../utils/errors.js';
import { prisma } from './prisma.js';

export interface ProjectGitHubInstallationWithDetails extends ProjectGitHubInstallation {
  githubInstallation: GitHubInstallation;
}

export interface ProjectGitHubInstallationRepository {
  findByProjectId(projectId: string): Promise<ProjectGitHubInstallationWithDetails | null>;
  linkInstallationSafely(params: {
    projectId: string;
    actorUserId: string;
    githubInstallationId: bigint;
  }): Promise<ProjectGitHubInstallationWithDetails>;
  unlinkInstallationSafely(params: {
    projectId: string;
    actorUserId: string;
  }): Promise<void>;
}

interface LockedGitHubInstallationRow {
  id: string;
  connected_by_user_id: string;
  status: GitHubInstallationStatus;
}

function isProjectUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }

  const target = error.meta?.target;
  if (Array.isArray(target)) {
    return target.some((col) => String(col).includes('project_id'));
  }
  if (typeof target === 'string') {
    return target.includes('project_id');
  }
  return true;
}

export async function lockActiveProjectAndAssertPermission(
  tx: Prisma.TransactionClient,
  projectId: string,
  actorUserId: string,
  permission: ProjectPermission,
): Promise<void> {
  const projectRows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM projects
    WHERE id = ${projectId}::uuid
      AND archived_at IS NULL
    FOR UPDATE
  `;

  if (projectRows.length === 0) {
    throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
  }

  const membership = await tx.projectMember.findUnique({
    where: {
      projectId_userId: {
        projectId,
        userId: actorUserId,
      },
    },
    select: { role: true },
  });

  if (!membership) {
    throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
  }

  authorizationService.assertProjectPermission(membership.role, permission);
}

export async function lockActiveProjectAndAssertManagePermission(
  tx: Prisma.TransactionClient,
  projectId: string,
  actorUserId: string,
): Promise<void> {
  return lockActiveProjectAndAssertPermission(tx, projectId, actorUserId, 'github:manage');
}

async function executeLinkTransaction(params: {
  projectId: string;
  actorUserId: string;
  githubInstallationId: bigint;
}): Promise<ProjectGitHubInstallationWithDetails> {
  return prisma.$transaction(async (tx) => {
    await lockActiveProjectAndAssertManagePermission(tx, params.projectId, params.actorUserId);

    const installationRows = await tx.$queryRaw<LockedGitHubInstallationRow[]>`
      SELECT id, connected_by_user_id, status
      FROM github_installations
      WHERE github_installation_id = ${params.githubInstallationId}
      FOR UPDATE
    `;

    const installation = installationRows[0];
    if (!installation || installation.connected_by_user_id !== params.actorUserId) {
      throw new NotFoundError('GitHub installation not found', 'GITHUB_INSTALLATION_NOT_FOUND');
    }

    if (installation.status !== 'ACTIVE') {
      throw new ConflictError(
        'Only ACTIVE GitHub installations can be linked to a project',
        'GITHUB_INSTALLATION_NOT_ACTIVE',
      );
    }

    const existingLink = await tx.projectGitHubInstallation.findUnique({
      where: { projectId: params.projectId },
      include: { githubInstallation: true },
    });

    if (existingLink) {
      if (existingLink.githubInstallationId === installation.id) {
        return existingLink;
      }

      throw new ConflictError(
        'Project is already linked to another GitHub installation; unlink it first before linking a different installation',
        'PROJECT_GITHUB_ALREADY_LINKED',
      );
    }

    return tx.projectGitHubInstallation.create({
      data: {
        projectId: params.projectId,
        githubInstallationId: installation.id,
        linkedByUserId: params.actorUserId,
      },
      include: { githubInstallation: true },
    });
  });
}

export const projectGitHubInstallationRepository: ProjectGitHubInstallationRepository = {
  async findByProjectId(projectId: string): Promise<ProjectGitHubInstallationWithDetails | null> {
    return prisma.projectGitHubInstallation.findUnique({
      where: { projectId },
      include: { githubInstallation: true },
    });
  },

  async linkInstallationSafely(params: {
    projectId: string;
    actorUserId: string;
    githubInstallationId: bigint;
  }): Promise<ProjectGitHubInstallationWithDetails> {
    try {
      return await executeLinkTransaction(params);
    } catch (error) {
      if (isProjectUniqueConstraintError(error)) {
        return executeLinkTransaction(params);
      }
      throw error;
    }
  },

  async unlinkInstallationSafely(params: {
    projectId: string;
    actorUserId: string;
  }): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await lockActiveProjectAndAssertManagePermission(tx, params.projectId, params.actorUserId);

      // Remove any project repository selection atomically with the installation unlink
      await tx.projectGitHubRepository.deleteMany({
        where: { projectId: params.projectId },
      });

      const existingLink = await tx.projectGitHubInstallation.findUnique({
        where: { projectId: params.projectId },
        select: { id: true },
      });

      if (!existingLink) {
        return;
      }

      await tx.projectGitHubInstallation.delete({
        where: { id: existingLink.id },
      });
    });
  },
};

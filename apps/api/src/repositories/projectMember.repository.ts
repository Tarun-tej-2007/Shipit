import type { Prisma, ProjectMember, ProjectRole } from '@prisma/client';
import { ConflictError, ForbiddenError, NotFoundError } from '../utils/errors.js';
import { prisma } from './prisma.js';
import type { ProjectMemberWithUser } from './project.repository.js';

const memberUserSelect = {
  id: true,
  email: true,
  name: true,
} as const;

interface LockedProjectRow {
  id: string;
  owner_id: string;
}

async function lockActiveProject(
  tx: Prisma.TransactionClient,
  projectId: string,
): Promise<LockedProjectRow> {
  const rows = await tx.$queryRaw<LockedProjectRow[]>`
    SELECT id, owner_id
    FROM projects
    WHERE id = ${projectId}::uuid
      AND archived_at IS NULL
    FOR UPDATE
  `;

  const project = rows[0];
  if (!project) {
    throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
  }

  return project;
}

async function assertActorCanManageMembers(
  tx: Prisma.TransactionClient,
  projectId: string,
  actorUserId: string,
): Promise<ProjectRole> {
  const actorMembership = await tx.projectMember.findUnique({
    where: {
      projectId_userId: {
        projectId,
        userId: actorUserId,
      },
    },
    select: { role: true },
  });

  if (!actorMembership) {
    throw new ForbiddenError('You do not have access to this project', 'PROJECT_ACCESS_DENIED');
  }

  if (actorMembership.role !== 'OWNER' && actorMembership.role !== 'ADMIN') {
    throw new ForbiddenError(
      `Role '${actorMembership.role}' does not have permission 'member:manage'`,
      'FORBIDDEN_PROJECT_ACTION',
    );
  }

  return actorMembership.role;
}

export const projectMemberRepository = {
  async findMembership(projectId: string, userId: string): Promise<ProjectMember | null> {
    return prisma.projectMember.findUnique({
      where: {
        projectId_userId: {
          projectId,
          userId,
        },
      },
    });
  },

  async listByProjectId(projectId: string): Promise<ProjectMemberWithUser[]> {
    return prisma.projectMember.findMany({
      where: { projectId },
      include: { user: { select: memberUserSelect } },
      orderBy: { createdAt: 'asc' },
    });
  },

  async addMemberSafely(params: {
    projectId: string;
    actorUserId: string;
    targetUserId: string;
    role: ProjectRole;
  }): Promise<ProjectMemberWithUser> {
    return prisma.$transaction(async (tx) => {
      await lockActiveProject(tx, params.projectId);
      const actorRole = await assertActorCanManageMembers(tx, params.projectId, params.actorUserId);

      if (actorRole === 'ADMIN' && params.role === 'OWNER') {
        throw new ForbiddenError(
          'Admins cannot assign the OWNER role',
          'FORBIDDEN_ROLE_ESCALATION',
        );
      }

      const existing = await tx.projectMember.findUnique({
        where: {
          projectId_userId: {
            projectId: params.projectId,
            userId: params.targetUserId,
          },
        },
        select: { id: true },
      });

      if (existing) {
        throw new ConflictError(
          'User is already a member of this project',
          'MEMBER_ALREADY_EXISTS',
        );
      }

      return tx.projectMember.create({
        data: {
          projectId: params.projectId,
          userId: params.targetUserId,
          role: params.role,
        },
        include: { user: { select: memberUserSelect } },
      });
    });
  },

  async updateRoleSafely(params: {
    projectId: string;
    actorUserId: string;
    targetUserId: string;
    nextRole: ProjectRole;
  }): Promise<ProjectMemberWithUser> {
    return prisma.$transaction(async (tx) => {
      const project = await lockActiveProject(tx, params.projectId);
      const actorRole = await assertActorCanManageMembers(tx, params.projectId, params.actorUserId);

      const targetMembership = await tx.projectMember.findUnique({
        where: {
          projectId_userId: {
            projectId: params.projectId,
            userId: params.targetUserId,
          },
        },
        include: { user: { select: memberUserSelect } },
      });

      if (!targetMembership) {
        throw new NotFoundError('Project member not found', 'MEMBER_NOT_FOUND');
      }

      if (actorRole === 'ADMIN') {
        if (targetMembership.role === 'OWNER') {
          throw new ForbiddenError(
            'Admins cannot modify project owner privileges',
            'FORBIDDEN_OWNER_MODIFICATION',
          );
        }
        if (params.nextRole === 'OWNER') {
          throw new ForbiddenError(
            'Admins cannot assign the OWNER role',
            'FORBIDDEN_ROLE_ESCALATION',
          );
        }
      }

      if (targetMembership.role === 'OWNER' && params.nextRole !== 'OWNER') {
        const owners = await tx.projectMember.findMany({
          where: {
            projectId: params.projectId,
            role: 'OWNER',
          },
          select: { userId: true },
        });

        if (owners.length <= 1) {
          throw new ConflictError(
            'Cannot demote the last owner of the project',
            'LAST_OWNER_PROTECTED',
          );
        }

        if (project.owner_id === params.targetUserId) {
          const replacementOwner = owners.find((o) => o.userId !== params.targetUserId);
          if (replacementOwner) {
            await tx.project.update({
              where: { id: params.projectId },
              data: { ownerId: replacementOwner.userId },
            });
          }
        }
      }

      return tx.projectMember.update({
        where: { id: targetMembership.id },
        data: { role: params.nextRole },
        include: { user: { select: memberUserSelect } },
      });
    });
  },

  async removeMemberSafely(params: {
    projectId: string;
    actorUserId: string;
    targetUserId: string;
  }): Promise<void> {
    await prisma.$transaction(async (tx) => {
      const project = await lockActiveProject(tx, params.projectId);
      const actorRole = await assertActorCanManageMembers(tx, params.projectId, params.actorUserId);

      const targetMembership = await tx.projectMember.findUnique({
        where: {
          projectId_userId: {
            projectId: params.projectId,
            userId: params.targetUserId,
          },
        },
      });

      if (!targetMembership) {
        throw new NotFoundError('Project member not found', 'MEMBER_NOT_FOUND');
      }

      if (actorRole === 'ADMIN' && targetMembership.role === 'OWNER') {
        throw new ForbiddenError(
          'Admins cannot remove a project owner',
          'FORBIDDEN_OWNER_MODIFICATION',
        );
      }

      if (targetMembership.role === 'OWNER') {
        const owners = await tx.projectMember.findMany({
          where: {
            projectId: params.projectId,
            role: 'OWNER',
          },
          select: { userId: true },
        });

        if (owners.length <= 1) {
          throw new ConflictError(
            'Cannot remove the last owner of the project',
            'LAST_OWNER_PROTECTED',
          );
        }

        if (project.owner_id === params.targetUserId) {
          const replacementOwner = owners.find((o) => o.userId !== params.targetUserId);
          if (replacementOwner) {
            await tx.project.update({
              where: { id: params.projectId },
              data: { ownerId: replacementOwner.userId },
            });
          }
        }
      }

      await tx.projectMember.delete({
        where: { id: targetMembership.id },
      });
    });
  },
};

import type { ProjectMember, ProjectRole } from '@prisma/client';
import { ConflictError, ForbiddenError, NotFoundError } from '../utils/errors.js';
import { prisma } from './prisma.js';
import type { ProjectMemberWithUser } from './project.repository.js';

const memberUserSelect = {
  id: true,
  email: true,
  name: true,
} as const;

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

  async addMember(
    projectId: string,
    userId: string,
    role: ProjectRole,
  ): Promise<ProjectMemberWithUser> {
    return prisma.projectMember.create({
      data: {
        projectId,
        userId,
        role,
      },
      include: { user: { select: memberUserSelect } },
    });
  },

  async updateRoleSafely(params: {
    projectId: string;
    targetUserId: string;
    nextRole: ProjectRole;
    actorRole: ProjectRole;
  }): Promise<ProjectMemberWithUser> {
    return prisma.$transaction(async (tx) => {
      const project = await tx.project.findFirst({
        where: { id: params.projectId, archivedAt: null },
        select: { id: true, ownerId: true },
      });

      if (!project) {
        throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
      }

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

      if (params.actorRole === 'ADMIN') {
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

        if (project.ownerId === params.targetUserId) {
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
    targetUserId: string;
    actorRole: ProjectRole;
  }): Promise<void> {
    await prisma.$transaction(async (tx) => {
      const project = await tx.project.findFirst({
        where: { id: params.projectId, archivedAt: null },
        select: { id: true, ownerId: true },
      });

      if (!project) {
        throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
      }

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

      if (params.actorRole === 'ADMIN' && targetMembership.role === 'OWNER') {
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

        if (project.ownerId === params.targetUserId) {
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

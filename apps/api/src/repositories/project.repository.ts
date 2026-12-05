import type { Prisma, Project, ProjectMember, ProjectRole } from '@prisma/client';
import { prisma } from './prisma.js';

export interface ProjectMemberWithUser extends ProjectMember {
  user: {
    id: string;
    email: string;
    name: string;
  };
}

export interface ProjectWithMembers extends Project {
  members: ProjectMemberWithUser[];
}

export interface ProjectListRecord extends Project {
  members: Array<{ role: ProjectRole }>;
  _count: {
    members: number;
  };
}

export interface CreateProjectRepoParams {
  name: string;
  slug: string;
  description: string | null;
  defaultBranch: string;
  ownerId: string;
}

export interface UpdateProjectRepoParams {
  name?: string;
  slug?: string;
  description?: string | null;
  defaultBranch?: string;
}

export interface ListAccessibleProjectsParams {
  userId: string;
  page: number;
  limit: number;
  search?: string;
}

const memberUserSelect = {
  id: true,
  email: true,
  name: true,
} as const;

export const projectRepository = {
  async createWithOwner(params: CreateProjectRepoParams): Promise<ProjectWithMembers> {
    return prisma.$transaction(async (tx) => {
      const project = await tx.project.create({
        data: {
          name: params.name,
          slug: params.slug,
          description: params.description,
          defaultBranch: params.defaultBranch,
          ownerId: params.ownerId,
        },
      });

      await tx.projectMember.create({
        data: {
          projectId: project.id,
          userId: params.ownerId,
          role: 'OWNER',
        },
      });

      const created = await tx.project.findUniqueOrThrow({
        where: { id: project.id },
        include: {
          members: {
            include: { user: { select: memberUserSelect } },
            orderBy: { createdAt: 'asc' },
          },
        },
      });

      return created;
    });
  },

  async findAccessiblePaginated(
    params: ListAccessibleProjectsParams,
  ): Promise<{ items: ProjectListRecord[]; total: number }> {
    const where: Prisma.ProjectWhereInput = {
      archivedAt: null,
      members: {
        some: { userId: params.userId },
      },
      ...(params.search
        ? {
            name: {
              contains: params.search,
              mode: 'insensitive',
            },
          }
        : {}),
    };

    const skip = (params.page - 1) * params.limit;

    const [items, total] = await prisma.$transaction([
      prisma.project.findMany({
        where,
        skip,
        take: params.limit,
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        include: {
          members: {
            where: { userId: params.userId },
            select: { role: true },
          },
          _count: {
            select: { members: true },
          },
        },
      }),
      prisma.project.count({ where }),
    ]);

    return { items, total };
  },

  async findActiveById(projectId: string): Promise<Project | null> {
    return prisma.project.findFirst({
      where: {
        id: projectId,
        archivedAt: null,
      },
    });
  },

  async findActiveDetailById(projectId: string): Promise<ProjectWithMembers | null> {
    return prisma.project.findFirst({
      where: {
        id: projectId,
        archivedAt: null,
      },
      include: {
        members: {
          include: { user: { select: memberUserSelect } },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
  },

  async findBySlug(slug: string): Promise<Project | null> {
    return prisma.project.findUnique({
      where: { slug },
    });
  },

  async updateActive(
    projectId: string,
    data: UpdateProjectRepoParams,
  ): Promise<ProjectWithMembers | null> {
    return prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM projects
        WHERE id = ${projectId}::uuid
          AND archived_at IS NULL
        FOR UPDATE
      `;

      if (locked.length === 0) {
        return null;
      }

      return tx.project.update({
        where: { id: projectId },
        data: {
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.slug !== undefined ? { slug: data.slug } : {}),
          ...(data.description !== undefined ? { description: data.description } : {}),
          ...(data.defaultBranch !== undefined ? { defaultBranch: data.defaultBranch } : {}),
        },
        include: {
          members: {
            include: { user: { select: memberUserSelect } },
            orderBy: { createdAt: 'asc' },
          },
        },
      });
    });
  },

  async archiveActive(
    projectId: string,
  ): Promise<{ id: string; slug: string; archivedAt: Date } | null> {
    return prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string; slug: string }>>`
        SELECT id, slug
        FROM projects
        WHERE id = ${projectId}::uuid
          AND archived_at IS NULL
        FOR UPDATE
      `;

      if (locked.length === 0) {
        return null;
      }

      const archivedAt = new Date();
      const updated = await tx.project.update({
        where: { id: projectId },
        data: { archivedAt },
        select: { id: true, slug: true, archivedAt: true },
      });

      return {
        id: updated.id,
        slug: updated.slug,
        archivedAt: updated.archivedAt ?? archivedAt,
      };
    });
  },
};

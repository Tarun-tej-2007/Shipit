import {
  Prisma,
  type ProjectEnvironment,
  type ProjectEnvironmentType,
} from '@prisma/client';
import type {
  CreateProjectEnvironmentInput,
  UpdateProjectEnvironmentInput,
} from '@shipit/shared';
import { ConflictError, NotFoundError } from '../utils/errors.js';
import { prisma } from './prisma.js';
import { lockActiveProjectAndAssertPermission } from './projectGitHubInstallation.repository.js';

export interface ProjectEnvironmentWithCount extends ProjectEnvironment {
  _count: {
    variables: number;
  };
}

export interface ProjectEnvironmentRepository {
  listByProjectId(projectId: string): Promise<ProjectEnvironmentWithCount[]>;
  findByIdAndProjectId(
    environmentId: string,
    projectId: string,
  ): Promise<ProjectEnvironmentWithCount | null>;
  createForProjectSafely(params: {
    projectId: string;
    actorUserId: string;
    slug: string;
    input: CreateProjectEnvironmentInput;
  }): Promise<ProjectEnvironmentWithCount>;
  initializeDefaultsForProjectSafely(params: {
    projectId: string;
    actorUserId: string;
    defaults: ReadonlyArray<{
      readonly type: ProjectEnvironmentType;
      readonly name: string;
      readonly slug: string;
      readonly branch: string | null;
      readonly autoDeploy: boolean;
      readonly isDefault: boolean;
    }>;
  }): Promise<ProjectEnvironmentWithCount[]>;
  updateForProjectSafely(params: {
    projectId: string;
    environmentId: string;
    actorUserId: string;
    input: UpdateProjectEnvironmentInput;
  }): Promise<ProjectEnvironmentWithCount>;
  deleteForProjectSafely(params: {
    projectId: string;
    environmentId: string;
    actorUserId: string;
  }): Promise<void>;
}

const COUNT_INCLUDE = {
  _count: {
    select: { variables: true },
  },
} as const;

const ENVIRONMENT_ORDER_BY: Prisma.ProjectEnvironmentOrderByWithRelationInput[] = [
  { isDefault: 'desc' },
  { createdAt: 'asc' },
  { id: 'asc' },
];

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export const projectEnvironmentRepository: ProjectEnvironmentRepository = {
  async listByProjectId(projectId: string): Promise<ProjectEnvironmentWithCount[]> {
    return prisma.projectEnvironment.findMany({
      where: { projectId },
      include: COUNT_INCLUDE,
      orderBy: ENVIRONMENT_ORDER_BY,
    });
  },

  async findByIdAndProjectId(
    environmentId: string,
    projectId: string,
  ): Promise<ProjectEnvironmentWithCount | null> {
    return prisma.projectEnvironment.findFirst({
      where: {
        id: environmentId,
        projectId,
      },
      include: COUNT_INCLUDE,
    });
  },

  async createForProjectSafely(params: {
    projectId: string;
    actorUserId: string;
    slug: string;
    input: CreateProjectEnvironmentInput;
  }): Promise<ProjectEnvironmentWithCount> {
    try {
      return await prisma.$transaction(async (tx) => {
        await lockActiveProjectAndAssertPermission(
          tx,
          params.projectId,
          params.actorUserId,
          'deployment:manage',
        );

        const existingByType = await tx.projectEnvironment.findUnique({
          where: {
            projectId_type: {
              projectId: params.projectId,
              type: params.input.type,
            },
          },
          select: { id: true },
        });
        if (existingByType) {
          throw new ConflictError(
            `An environment of type '${params.input.type}' already exists for this project`,
            'ENVIRONMENT_ALREADY_EXISTS',
          );
        }

        const existingBySlug = await tx.projectEnvironment.findUnique({
          where: {
            projectId_slug: {
              projectId: params.projectId,
              slug: params.slug,
            },
          },
          select: { id: true },
        });
        if (existingBySlug) {
          throw new ConflictError(
            `An environment with slug '${params.slug}' already exists for this project`,
            'ENVIRONMENT_ALREADY_EXISTS',
          );
        }

        const existingCount = await tx.projectEnvironment.count({
          where: { projectId: params.projectId },
        });
        const shouldBeDefault =
          params.input.isDefault ?? (existingCount === 0 && params.input.type === 'PRODUCTION');

        if (shouldBeDefault) {
          await tx.projectEnvironment.updateMany({
            where: { projectId: params.projectId, isDefault: true },
            data: { isDefault: false },
          });
        }

        return tx.projectEnvironment.create({
          data: {
            projectId: params.projectId,
            type: params.input.type,
            name: params.input.name,
            slug: params.slug,
            description: params.input.description ?? null,
            branch: params.input.branch ?? null,
            autoDeploy: params.input.autoDeploy ?? false,
            isDefault: shouldBeDefault,
            deploymentConfigOverrides: params.input.deploymentConfigOverrides ?? {},
            createdByUserId: params.actorUserId,
          },
          include: COUNT_INCLUDE,
        });
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ConflictError(
          'An environment with this type or slug already exists for this project',
          'ENVIRONMENT_ALREADY_EXISTS',
        );
      }
      throw error;
    }
  },

  async initializeDefaultsForProjectSafely(params: {
    projectId: string;
    actorUserId: string;
    defaults: ReadonlyArray<{
      readonly type: ProjectEnvironmentType;
      readonly name: string;
      readonly slug: string;
      readonly branch: string | null;
      readonly autoDeploy: boolean;
      readonly isDefault: boolean;
    }>;
  }): Promise<ProjectEnvironmentWithCount[]> {
    try {
      return await prisma.$transaction(async (tx) => {
        await lockActiveProjectAndAssertPermission(
          tx,
          params.projectId,
          params.actorUserId,
          'deployment:manage',
        );

        const existing = await tx.projectEnvironment.findMany({
          where: { projectId: params.projectId },
          select: { type: true, slug: true, isDefault: true },
        });
        const existingTypes = new Set(existing.map((e) => e.type));
        const existingSlugs = new Set(existing.map((e) => e.slug));
        const hasDefault = existing.some((e) => e.isDefault);

        for (const def of params.defaults) {
          if (existingTypes.has(def.type) || existingSlugs.has(def.slug)) {
            continue;
          }

          await tx.projectEnvironment.create({
            data: {
              projectId: params.projectId,
              type: def.type,
              name: def.name,
              slug: def.slug,
              branch: def.branch,
              autoDeploy: def.autoDeploy,
              isDefault: !hasDefault && def.isDefault,
              deploymentConfigOverrides: {},
              createdByUserId: params.actorUserId,
            },
          });
        }

        return tx.projectEnvironment.findMany({
          where: { projectId: params.projectId },
          include: COUNT_INCLUDE,
          orderBy: ENVIRONMENT_ORDER_BY,
        });
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ConflictError(
          'Concurrent default environment initialization conflicted; please retry',
          'ENVIRONMENT_ALREADY_EXISTS',
        );
      }
      throw error;
    }
  },

  async updateForProjectSafely(params: {
    projectId: string;
    environmentId: string;
    actorUserId: string;
    input: UpdateProjectEnvironmentInput;
  }): Promise<ProjectEnvironmentWithCount> {
    return prisma.$transaction(async (tx) => {
      await lockActiveProjectAndAssertPermission(
        tx,
        params.projectId,
        params.actorUserId,
        'deployment:manage',
      );

      const lockedRows = await tx.$queryRaw<
        Array<{ id: string; deployment_config_overrides: Prisma.JsonValue }>
      >`
        SELECT id, deployment_config_overrides
        FROM project_environments
        WHERE id = ${params.environmentId}::uuid
          AND project_id = ${params.projectId}::uuid
        FOR UPDATE
      `;

      const existing = lockedRows[0];
      if (!existing) {
        throw new NotFoundError('Environment not found', 'ENVIRONMENT_NOT_FOUND');
      }

      if (params.input.isDefault === true) {
        await tx.projectEnvironment.updateMany({
          where: {
            projectId: params.projectId,
            isDefault: true,
            id: { not: params.environmentId },
          },
          data: { isDefault: false },
        });
      }

      const nextOverrides =
        params.input.deploymentConfigOverrides !== undefined
          ? ({
              ...(typeof existing.deployment_config_overrides === 'object' &&
              existing.deployment_config_overrides !== null &&
              !Array.isArray(existing.deployment_config_overrides)
                ? existing.deployment_config_overrides
                : {}),
              ...params.input.deploymentConfigOverrides,
            } as Prisma.InputJsonValue)
          : undefined;

      return tx.projectEnvironment.update({
        where: { id: params.environmentId },
        data: {
          ...(params.input.name !== undefined ? { name: params.input.name } : {}),
          ...(params.input.description !== undefined
            ? { description: params.input.description }
            : {}),
          ...(params.input.branch !== undefined ? { branch: params.input.branch } : {}),
          ...(params.input.autoDeploy !== undefined
            ? { autoDeploy: params.input.autoDeploy }
            : {}),
          ...(params.input.isDefault !== undefined ? { isDefault: params.input.isDefault } : {}),
          ...(nextOverrides !== undefined ? { deploymentConfigOverrides: nextOverrides } : {}),
        },
        include: COUNT_INCLUDE,
      });
    });
  },

  async deleteForProjectSafely(params: {
    projectId: string;
    environmentId: string;
    actorUserId: string;
  }): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await lockActiveProjectAndAssertPermission(
        tx,
        params.projectId,
        params.actorUserId,
        'deployment:manage',
      );

      const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM project_environments
        WHERE id = ${params.environmentId}::uuid
          AND project_id = ${params.projectId}::uuid
        FOR UPDATE
      `;

      if (lockedRows.length === 0) {
        throw new NotFoundError('Environment not found', 'ENVIRONMENT_NOT_FOUND');
      }

      await tx.projectEnvironment.delete({
        where: { id: params.environmentId },
      });
    });
  },
};

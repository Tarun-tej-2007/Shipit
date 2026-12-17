import { Prisma, type ProjectEnvironmentVariable } from '@prisma/client';
import { ConflictError, NotFoundError } from '../utils/errors.js';
import { prisma } from './prisma.js';
import { lockActiveProjectAndAssertPermission } from './projectGitHubInstallation.repository.js';

export interface CreateProjectEnvironmentVariableParams {
  readonly projectId: string;
  readonly environmentId: string;
  readonly actorUserId: string;
  readonly key: string;
  readonly isSecret: boolean;
  readonly encryptedValue: string;
  readonly encryptionKeyId: string;
}

export interface UpdateEnvironmentVariablePatch {
  readonly key?: string;
  readonly isSecret?: boolean;
  readonly encryptedValue?: string;
  readonly encryptionKeyId?: string;
}

export interface ProjectEnvironmentVariableRepository {
  findEnvironmentAndVariables(
    projectId: string,
    environmentId: string,
  ): Promise<{ exists: boolean; variables: ProjectEnvironmentVariable[] }>;
  createSafely(
    params: CreateProjectEnvironmentVariableParams,
  ): Promise<ProjectEnvironmentVariable>;
  updateWithTransformSafely(params: {
    projectId: string;
    environmentId: string;
    variableId: string;
    actorUserId: string;
    transform: (existing: ProjectEnvironmentVariable) => UpdateEnvironmentVariablePatch;
  }): Promise<ProjectEnvironmentVariable>;
  deleteSafely(params: {
    projectId: string;
    environmentId: string;
    variableId: string;
    actorUserId: string;
  }): Promise<void>;
}

function isUniqueVariableError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export const projectEnvironmentVariableRepository: ProjectEnvironmentVariableRepository = {
  async findEnvironmentAndVariables(
    projectId: string,
    environmentId: string,
  ): Promise<{ exists: boolean; variables: ProjectEnvironmentVariable[] }> {
    const environment = await prisma.projectEnvironment.findFirst({
      where: { id: environmentId, projectId },
      select: { id: true },
    });
    if (!environment) {
      return { exists: false, variables: [] };
    }

    const variables = await prisma.projectEnvironmentVariable.findMany({
      where: {
        projectId,
        environmentId,
      },
      orderBy: [{ key: 'asc' }, { id: 'asc' }],
    });

    return { exists: true, variables };
  },

  async createSafely(
    params: CreateProjectEnvironmentVariableParams,
  ): Promise<ProjectEnvironmentVariable> {
    try {
      return await prisma.$transaction(async (tx) => {
        await lockActiveProjectAndAssertPermission(
          tx,
          params.projectId,
          params.actorUserId,
          'deployment:manage',
        );

        const envRows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM project_environments
          WHERE id = ${params.environmentId}::uuid
            AND project_id = ${params.projectId}::uuid
          FOR UPDATE
        `;
        if (envRows.length === 0) {
          throw new NotFoundError('Environment not found', 'ENVIRONMENT_NOT_FOUND');
        }

        const existingByKey = await tx.projectEnvironmentVariable.findUnique({
          where: {
            environmentId_key: {
              environmentId: params.environmentId,
              key: params.key,
            },
          },
          select: { id: true },
        });
        if (existingByKey) {
          throw new ConflictError(
            `Environment variable '${params.key}' already exists in this environment`,
            'ENVIRONMENT_VARIABLE_ALREADY_EXISTS',
          );
        }

        return tx.projectEnvironmentVariable.create({
          data: {
            projectId: params.projectId,
            environmentId: params.environmentId,
            key: params.key,
            isSecret: params.isSecret,
            encryptedValue: params.encryptedValue,
            encryptionKeyId: params.encryptionKeyId,
            createdByUserId: params.actorUserId,
            updatedByUserId: params.actorUserId,
          },
        });
      });
    } catch (error) {
      if (isUniqueVariableError(error)) {
        throw new ConflictError(
          `Environment variable '${params.key}' already exists in this environment`,
          'ENVIRONMENT_VARIABLE_ALREADY_EXISTS',
        );
      }
      throw error;
    }
  },

  async updateWithTransformSafely(params: {
    projectId: string;
    environmentId: string;
    variableId: string;
    actorUserId: string;
    transform: (existing: ProjectEnvironmentVariable) => UpdateEnvironmentVariablePatch;
  }): Promise<ProjectEnvironmentVariable> {
    try {
      return await prisma.$transaction(async (tx) => {
        await lockActiveProjectAndAssertPermission(
          tx,
          params.projectId,
          params.actorUserId,
          'deployment:manage',
        );

        const envRows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM project_environments
          WHERE id = ${params.environmentId}::uuid
            AND project_id = ${params.projectId}::uuid
          FOR UPDATE
        `;
        if (envRows.length === 0) {
          throw new NotFoundError('Environment not found', 'ENVIRONMENT_NOT_FOUND');
        }

        const lockedVarRows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM project_environment_variables
          WHERE id = ${params.variableId}::uuid
            AND environment_id = ${params.environmentId}::uuid
            AND project_id = ${params.projectId}::uuid
          FOR UPDATE
        `;
        if (lockedVarRows.length === 0) {
          throw new NotFoundError(
            'Environment variable not found',
            'ENVIRONMENT_VARIABLE_NOT_FOUND',
          );
        }

        const existing = await tx.projectEnvironmentVariable.findUniqueOrThrow({
          where: { id: params.variableId },
        });

        const patch = params.transform(existing);

        if (patch.key !== undefined && patch.key !== existing.key) {
          const conflicting = await tx.projectEnvironmentVariable.findUnique({
            where: {
              environmentId_key: {
                environmentId: params.environmentId,
                key: patch.key,
              },
            },
            select: { id: true },
          });
          if (conflicting) {
            throw new ConflictError(
              `Environment variable '${patch.key}' already exists in this environment`,
              'ENVIRONMENT_VARIABLE_ALREADY_EXISTS',
            );
          }
        }

        return tx.projectEnvironmentVariable.update({
          where: { id: params.variableId },
          data: {
            ...(patch.key !== undefined ? { key: patch.key } : {}),
            ...(patch.isSecret !== undefined ? { isSecret: patch.isSecret } : {}),
            ...(patch.encryptedValue !== undefined
              ? { encryptedValue: patch.encryptedValue }
              : {}),
            ...(patch.encryptionKeyId !== undefined
              ? { encryptionKeyId: patch.encryptionKeyId }
              : {}),
            updatedByUserId: params.actorUserId,
          },
        });
      });
    } catch (error) {
      if (isUniqueVariableError(error)) {
        throw new ConflictError(
          'An environment variable with that key already exists in this environment',
          'ENVIRONMENT_VARIABLE_ALREADY_EXISTS',
        );
      }
      throw error;
    }
  },

  async deleteSafely(params: {
    projectId: string;
    environmentId: string;
    variableId: string;
    actorUserId: string;
  }): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await lockActiveProjectAndAssertPermission(
        tx,
        params.projectId,
        params.actorUserId,
        'deployment:manage',
      );

      const envRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM project_environments
        WHERE id = ${params.environmentId}::uuid
          AND project_id = ${params.projectId}::uuid
        FOR UPDATE
      `;
      if (envRows.length === 0) {
        throw new NotFoundError('Environment not found', 'ENVIRONMENT_NOT_FOUND');
      }

      const lockedVarRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM project_environment_variables
        WHERE id = ${params.variableId}::uuid
          AND environment_id = ${params.environmentId}::uuid
          AND project_id = ${params.projectId}::uuid
        FOR UPDATE
      `;
      if (lockedVarRows.length === 0) {
        throw new NotFoundError('Environment variable not found', 'ENVIRONMENT_VARIABLE_NOT_FOUND');
      }

      await tx.projectEnvironmentVariable.delete({
        where: { id: params.variableId },
      });
    });
  },
};

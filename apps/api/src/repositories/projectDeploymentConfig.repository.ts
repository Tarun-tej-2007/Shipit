import { Prisma, type ProjectDeploymentConfig } from '@prisma/client';
import type { UpdateProjectDeploymentConfigInput } from '@shipit/shared';
import { prisma } from './prisma.js';
import { lockActiveProjectAndAssertPermission } from './projectGitHubInstallation.repository.js';

export interface ProjectDeploymentConfigWithRepo extends ProjectDeploymentConfig {
  projectGitHubRepository: {
    id: string;
    githubRepositoryId: bigint;
    fullName: string;
  } | null;
}

export interface UpsertProjectDeploymentConfigParams {
  readonly projectId: string;
  readonly actorUserId: string;
  readonly input: UpdateProjectDeploymentConfigInput;
}

export interface ProjectDeploymentConfigRepository {
  findByProjectId(projectId: string): Promise<ProjectDeploymentConfigWithRepo | null>;
  upsertForProjectSafely(
    params: UpsertProjectDeploymentConfigParams,
  ): Promise<ProjectDeploymentConfigWithRepo>;
}

const REPO_INCLUDE = {
  projectGitHubRepository: {
    select: {
      id: true,
      githubRepositoryId: true,
      fullName: true,
    },
  },
} as const;

function isRetryableConfigRaceError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) {
    return false;
  }
  return error.code === 'P2002' || error.code === 'P2034';
}

async function upsertConfigInTx(
  tx: Prisma.TransactionClient,
  params: UpsertProjectDeploymentConfigParams,
): Promise<ProjectDeploymentConfigWithRepo> {
  await lockActiveProjectAndAssertPermission(
    tx,
    params.projectId,
    params.actorUserId,
    'deployment:manage',
  );

  const selectedRepo = await tx.projectGitHubRepository.findUnique({
    where: { projectId: params.projectId },
    select: { id: true, githubRepositoryId: true },
  });

  const existingRows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM project_deployment_configs
    WHERE project_id = ${params.projectId}::uuid
    FOR UPDATE
  `;

  const input = params.input;

  if (existingRows.length === 0) {
    return tx.projectDeploymentConfig.create({
      data: {
        projectId: params.projectId,
        projectGitHubRepositoryId: selectedRepo?.id ?? null,
        githubRepositoryId: selectedRepo?.githubRepositoryId ?? null,
        framework: input.framework ?? 'NONE',
        runtime: input.runtime ?? 'CUSTOM',
        runtimeVersion: input.runtimeVersion ?? null,
        packageManager: input.packageManager ?? null,
        installCommand: input.installCommand ?? null,
        buildCommand: input.buildCommand ?? null,
        startCommand: input.startCommand ?? null,
        rootDirectory: input.rootDirectory ?? '.',
        outputDirectory: input.outputDirectory ?? null,
        buildMetadata: input.buildMetadata ?? {},
        updatedByUserId: params.actorUserId,
      },
      include: REPO_INCLUDE,
    });
  }

  return tx.projectDeploymentConfig.update({
    where: { projectId: params.projectId },
    data: {
      projectGitHubRepositoryId: selectedRepo?.id ?? null,
      githubRepositoryId: selectedRepo?.githubRepositoryId ?? null,
      ...(input.framework !== undefined ? { framework: input.framework } : {}),
      ...(input.runtime !== undefined ? { runtime: input.runtime } : {}),
      ...(input.runtimeVersion !== undefined ? { runtimeVersion: input.runtimeVersion } : {}),
      ...(input.packageManager !== undefined ? { packageManager: input.packageManager } : {}),
      ...(input.installCommand !== undefined ? { installCommand: input.installCommand } : {}),
      ...(input.buildCommand !== undefined ? { buildCommand: input.buildCommand } : {}),
      ...(input.startCommand !== undefined ? { startCommand: input.startCommand } : {}),
      ...(input.rootDirectory !== undefined ? { rootDirectory: input.rootDirectory } : {}),
      ...(input.outputDirectory !== undefined ? { outputDirectory: input.outputDirectory } : {}),
      ...(input.buildMetadata !== undefined ? { buildMetadata: input.buildMetadata } : {}),
      updatedByUserId: params.actorUserId,
    },
    include: REPO_INCLUDE,
  });
}

export const projectDeploymentConfigRepository: ProjectDeploymentConfigRepository = {
  async findByProjectId(projectId: string): Promise<ProjectDeploymentConfigWithRepo | null> {
    return prisma.projectDeploymentConfig.findUnique({
      where: { projectId },
      include: REPO_INCLUDE,
    });
  },

  async upsertForProjectSafely(
    params: UpsertProjectDeploymentConfigParams,
  ): Promise<ProjectDeploymentConfigWithRepo> {
    try {
      return await prisma.$transaction((tx) => upsertConfigInTx(tx, params));
    } catch (error) {
      if (isRetryableConfigRaceError(error)) {
        return prisma.$transaction((tx) => upsertConfigInTx(tx, params));
      }
      throw error;
    }
  },
};

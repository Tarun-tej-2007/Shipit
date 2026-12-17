import {
  type CreateEnvironmentVariableInput,
  type CreateProjectEnvironmentInput,
  deploymentBuildMetadataSchema,
  type DeploymentBuildMetadata,
  environmentDeploymentOverridesSchema,
  type EnvironmentDeploymentOverrides,
  type EnvironmentVariableDTO,
  type ProjectDeploymentConfigConnectionDTO,
  type ProjectDeploymentConfigDTO,
  type ProjectEnvironmentDTO,
  type UpdateEnvironmentVariableInput,
  type UpdateProjectDeploymentConfigInput,
  type UpdateProjectEnvironmentInput,
} from '@shipit/shared';
import type { ProjectEnvironmentVariable } from '@prisma/client';
import {
  projectDeploymentConfigRepository,
  type ProjectDeploymentConfigRepository,
  type ProjectDeploymentConfigWithRepo,
} from '../repositories/projectDeploymentConfig.repository.js';
import {
  projectEnvironmentRepository,
  type ProjectEnvironmentRepository,
  type ProjectEnvironmentWithCount,
} from '../repositories/projectEnvironment.repository.js';
import {
  projectEnvironmentVariableRepository,
  type ProjectEnvironmentVariableRepository,
  type UpdateEnvironmentVariablePatch,
} from '../repositories/projectEnvironmentVariable.repository.js';
import { AppError, BadRequestError, NotFoundError } from '../utils/errors.js';
import {
  secretEncryptionService,
  type SecretEncryptionProvider,
} from '../utils/secretEncryption.js';

export const SECRET_MASK = '••••••••';

const DEFAULT_ENVIRONMENTS = [
  {
    type: 'DEVELOPMENT' as const,
    name: 'Development',
    slug: 'development',
    branch: 'develop',
    autoDeploy: false,
    isDefault: false,
  },
  {
    type: 'PREVIEW' as const,
    name: 'Preview',
    slug: 'preview',
    branch: null,
    autoDeploy: false,
    isDefault: false,
  },
  {
    type: 'PRODUCTION' as const,
    name: 'Production',
    slug: 'production',
    branch: 'main',
    autoDeploy: false,
    isDefault: true,
  },
] as const;

function sanitizeEnvironmentSlug(input: CreateProjectEnvironmentInput): string {
  if (input.slug) {
    return input.slug;
  }

  const fromName = input.name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);

  if (fromName.length >= 2) {
    return fromName;
  }

  return input.type.toLowerCase();
}

function parseBuildMetadata(raw: unknown): DeploymentBuildMetadata {
  const parsed = deploymentBuildMetadataSchema.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

function parseEnvironmentOverrides(raw: unknown): EnvironmentDeploymentOverrides {
  const parsed = environmentDeploymentOverridesSchema.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

function toDeploymentConfigDTO(
  record: ProjectDeploymentConfigWithRepo,
): ProjectDeploymentConfigDTO {
  const effectiveGitHubRepoId =
    record.projectGitHubRepository?.githubRepositoryId ??
    (record.projectGitHubRepositoryId ? record.githubRepositoryId : null);

  return {
    id: record.id,
    projectId: record.projectId,
    projectGitHubRepositoryId: record.projectGitHubRepositoryId,
    githubRepositoryId: effectiveGitHubRepoId ? effectiveGitHubRepoId.toString() : null,
    repositoryFullName: record.projectGitHubRepository?.fullName ?? null,
    framework: record.framework,
    runtime: record.runtime,
    runtimeVersion: record.runtimeVersion,
    packageManager: record.packageManager,
    installCommand: record.installCommand,
    buildCommand: record.buildCommand,
    startCommand: record.startCommand,
    rootDirectory: record.rootDirectory,
    outputDirectory: record.outputDirectory,
    buildMetadata: parseBuildMetadata(record.buildMetadata),
    updatedByUserId: record.updatedByUserId,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function toEnvironmentDTO(record: ProjectEnvironmentWithCount): ProjectEnvironmentDTO {
  return {
    id: record.id,
    projectId: record.projectId,
    type: record.type,
    name: record.name,
    slug: record.slug,
    description: record.description,
    branch: record.branch,
    autoDeploy: record.autoDeploy,
    isDefault: record.isDefault,
    deploymentConfigOverrides: parseEnvironmentOverrides(record.deploymentConfigOverrides),
    variableCount: record._count.variables,
    createdByUserId: record.createdByUserId,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function toEnvironmentVariableDTO(
  record: ProjectEnvironmentVariable,
  plaintextNonSecretValue: string | null,
): EnvironmentVariableDTO {
  return {
    id: record.id,
    projectId: record.projectId,
    environmentId: record.environmentId,
    key: record.key,
    isSecret: record.isSecret,
    value: record.isSecret ? null : plaintextNonSecretValue,
    maskedValue: record.isSecret ? SECRET_MASK : null,
    createdByUserId: record.createdByUserId,
    updatedByUserId: record.updatedByUserId,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

export interface CreateProjectDeploymentServiceDeps {
  readonly configRepository?: ProjectDeploymentConfigRepository;
  readonly environmentRepository?: ProjectEnvironmentRepository;
  readonly variableRepository?: ProjectEnvironmentVariableRepository;
  readonly encryptionProvider?: SecretEncryptionProvider;
}

export interface ProjectDeploymentService {
  getDeploymentConfig(projectId: string): Promise<ProjectDeploymentConfigConnectionDTO>;
  upsertDeploymentConfig(
    projectId: string,
    actorUserId: string,
    input: UpdateProjectDeploymentConfigInput,
  ): Promise<ProjectDeploymentConfigConnectionDTO>;
  listEnvironments(projectId: string): Promise<ProjectEnvironmentDTO[]>;
  getEnvironment(projectId: string, environmentId: string): Promise<ProjectEnvironmentDTO>;
  createEnvironment(
    projectId: string,
    actorUserId: string,
    input: CreateProjectEnvironmentInput,
  ): Promise<ProjectEnvironmentDTO>;
  initializeDefaultEnvironments(
    projectId: string,
    actorUserId: string,
  ): Promise<ProjectEnvironmentDTO[]>;
  updateEnvironment(
    projectId: string,
    environmentId: string,
    actorUserId: string,
    input: UpdateProjectEnvironmentInput,
  ): Promise<ProjectEnvironmentDTO>;
  deleteEnvironment(
    projectId: string,
    environmentId: string,
    actorUserId: string,
  ): Promise<void>;
  listEnvironmentVariables(
    projectId: string,
    environmentId: string,
  ): Promise<EnvironmentVariableDTO[]>;
  createEnvironmentVariable(
    projectId: string,
    environmentId: string,
    actorUserId: string,
    input: CreateEnvironmentVariableInput,
  ): Promise<EnvironmentVariableDTO>;
  updateEnvironmentVariable(
    projectId: string,
    environmentId: string,
    variableId: string,
    actorUserId: string,
    input: UpdateEnvironmentVariableInput,
  ): Promise<EnvironmentVariableDTO>;
  deleteEnvironmentVariable(
    projectId: string,
    environmentId: string,
    variableId: string,
    actorUserId: string,
  ): Promise<void>;
}

export function createProjectDeploymentService(
  deps: CreateProjectDeploymentServiceDeps = {},
): ProjectDeploymentService {
  const configRepository = deps.configRepository ?? projectDeploymentConfigRepository;
  const environmentRepository = deps.environmentRepository ?? projectEnvironmentRepository;
  const variableRepository = deps.variableRepository ?? projectEnvironmentVariableRepository;
  const encryption = deps.encryptionProvider ?? secretEncryptionService;

  return {
    async getDeploymentConfig(
      projectId: string,
    ): Promise<ProjectDeploymentConfigConnectionDTO> {
      try {
        const record = await configRepository.findByProjectId(projectId);
        return {
          projectId,
          configured: record !== null,
          config: record ? toDeploymentConfigDTO(record) : null,
        };
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to retrieve project deployment configuration',
          500,
          'PROJECT_DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async upsertDeploymentConfig(
      projectId: string,
      actorUserId: string,
      input: UpdateProjectDeploymentConfigInput,
    ): Promise<ProjectDeploymentConfigConnectionDTO> {
      try {
        const saved = await configRepository.upsertForProjectSafely({
          projectId,
          actorUserId,
          input,
        });
        return {
          projectId,
          configured: true,
          config: toDeploymentConfigDTO(saved),
        };
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to update project deployment configuration',
          500,
          'PROJECT_DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async listEnvironments(projectId: string): Promise<ProjectEnvironmentDTO[]> {
      try {
        const rows = await environmentRepository.listByProjectId(projectId);
        return rows.map(toEnvironmentDTO);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to list project environments',
          500,
          'PROJECT_DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async getEnvironment(
      projectId: string,
      environmentId: string,
    ): Promise<ProjectEnvironmentDTO> {
      try {
        const row = await environmentRepository.findByIdAndProjectId(environmentId, projectId);
        if (!row) {
          throw new NotFoundError('Environment not found', 'ENVIRONMENT_NOT_FOUND');
        }
        return toEnvironmentDTO(row);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to retrieve project environment',
          500,
          'PROJECT_DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async createEnvironment(
      projectId: string,
      actorUserId: string,
      input: CreateProjectEnvironmentInput,
    ): Promise<ProjectEnvironmentDTO> {
      try {
        const slug = sanitizeEnvironmentSlug(input);
        const created = await environmentRepository.createForProjectSafely({
          projectId,
          actorUserId,
          slug,
          input,
        });
        return toEnvironmentDTO(created);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to create project environment',
          500,
          'PROJECT_DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async initializeDefaultEnvironments(
      projectId: string,
      actorUserId: string,
    ): Promise<ProjectEnvironmentDTO[]> {
      try {
        const rows = await environmentRepository.initializeDefaultsForProjectSafely({
          projectId,
          actorUserId,
          defaults: DEFAULT_ENVIRONMENTS,
        });
        return rows.map(toEnvironmentDTO);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to initialize default project environments',
          500,
          'PROJECT_DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async updateEnvironment(
      projectId: string,
      environmentId: string,
      actorUserId: string,
      input: UpdateProjectEnvironmentInput,
    ): Promise<ProjectEnvironmentDTO> {
      try {
        const updated = await environmentRepository.updateForProjectSafely({
          projectId,
          environmentId,
          actorUserId,
          input,
        });
        return toEnvironmentDTO(updated);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to update project environment',
          500,
          'PROJECT_DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async deleteEnvironment(
      projectId: string,
      environmentId: string,
      actorUserId: string,
    ): Promise<void> {
      try {
        await environmentRepository.deleteForProjectSafely({
          projectId,
          environmentId,
          actorUserId,
        });
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to delete project environment',
          500,
          'PROJECT_DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async listEnvironmentVariables(
      projectId: string,
      environmentId: string,
    ): Promise<EnvironmentVariableDTO[]> {
      try {
        const { exists, variables } = await variableRepository.findEnvironmentAndVariables(
          projectId,
          environmentId,
        );
        if (!exists) {
          throw new NotFoundError('Environment not found', 'ENVIRONMENT_NOT_FOUND');
        }

        // Verify encryption configuration before returning variables; never decrypt secrets for list/read responses
        return variables.map((variable) => {
          if (variable.isSecret) {
            return toEnvironmentVariableDTO(variable, null);
          }

          const plaintext = encryption.decrypt(
            {
              encryptedValue: variable.encryptedValue,
              encryptionKeyId: variable.encryptionKeyId,
            },
            {
              projectId: variable.projectId,
              environmentId: variable.environmentId,
              key: variable.key,
            },
          );
          return toEnvironmentVariableDTO(variable, plaintext);
        });
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to list environment variables',
          500,
          'PROJECT_DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async createEnvironmentVariable(
      projectId: string,
      environmentId: string,
      actorUserId: string,
      input: CreateEnvironmentVariableInput,
    ): Promise<EnvironmentVariableDTO> {
      try {
        const encrypted = encryption.encrypt(input.value, {
          projectId,
          environmentId,
          key: input.key,
        });

        const created = await variableRepository.createSafely({
          projectId,
          environmentId,
          actorUserId,
          key: input.key,
          isSecret: input.isSecret,
          encryptedValue: encrypted.encryptedValue,
          encryptionKeyId: encrypted.encryptionKeyId,
        });

        return toEnvironmentVariableDTO(created, input.isSecret ? null : input.value);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to create environment variable',
          500,
          'PROJECT_DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async updateEnvironmentVariable(
      projectId: string,
      environmentId: string,
      variableId: string,
      actorUserId: string,
      input: UpdateEnvironmentVariableInput,
    ): Promise<EnvironmentVariableDTO> {
      try {
        // Ensure encryption configuration exists before acquiring DB locks
        encryption.getActiveKeyId();

        let nonSecretPlaintext: string | null = null;

        const updated = await variableRepository.updateWithTransformSafely({
          projectId,
          environmentId,
          variableId,
          actorUserId,
          transform: (existing): UpdateEnvironmentVariablePatch => {
            const nextKey = input.key ?? existing.key;
            const nextIsSecret = input.isSecret ?? existing.isSecret;

            if (existing.isSecret && nextIsSecret === false && input.value === undefined) {
              throw new BadRequestError(
                'A new value must be provided when converting a secret variable to non-secret',
                'SECRET_UNMASK_REQUIRES_VALUE',
              );
            }

            const shouldDecryptExisting =
              input.value === undefined &&
              (nextKey !== existing.key ||
                !nextIsSecret ||
                encryption.needsReencryption(existing.encryptionKeyId));

            const effectivePlaintext =
              input.value !== undefined
                ? input.value
                : shouldDecryptExisting
                  ? encryption.decrypt(
                      {
                        encryptedValue: existing.encryptedValue,
                        encryptionKeyId: existing.encryptionKeyId,
                      },
                      {
                        projectId: existing.projectId,
                        environmentId: existing.environmentId,
                        key: existing.key,
                      },
                    )
                  : null;

            nonSecretPlaintext = nextIsSecret ? null : effectivePlaintext;

            if (
              effectivePlaintext !== null &&
              (input.value !== undefined ||
                nextKey !== existing.key ||
                encryption.needsReencryption(existing.encryptionKeyId))
            ) {
              const reencrypted = encryption.encrypt(effectivePlaintext, {
                projectId: existing.projectId,
                environmentId: existing.environmentId,
                key: nextKey,
              });
              return {
                ...(input.key !== undefined ? { key: nextKey } : {}),
                ...(input.isSecret !== undefined ? { isSecret: nextIsSecret } : {}),
                encryptedValue: reencrypted.encryptedValue,
                encryptionKeyId: reencrypted.encryptionKeyId,
              };
            }

            return {
              ...(input.key !== undefined ? { key: nextKey } : {}),
              ...(input.isSecret !== undefined ? { isSecret: nextIsSecret } : {}),
            };
          },
        });

        return toEnvironmentVariableDTO(updated, nonSecretPlaintext);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to update environment variable',
          500,
          'PROJECT_DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async deleteEnvironmentVariable(
      projectId: string,
      environmentId: string,
      variableId: string,
      actorUserId: string,
    ): Promise<void> {
      try {
        await variableRepository.deleteSafely({
          projectId,
          environmentId,
          variableId,
          actorUserId,
        });
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to delete environment variable',
          500,
          'PROJECT_DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },
  };
}

export const projectDeploymentService = createProjectDeploymentService();

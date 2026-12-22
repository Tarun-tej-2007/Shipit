import crypto from 'node:crypto';
import {
  type CancelProjectDeploymentInput,
  type CreateProjectDeploymentInput,
  deploymentBuildMetadataSchema,
  type DeploymentBuildMetadata,
  deploymentBuildOutputSummarySchema,
  type DeploymentBuildOutputSummary,
  type DeploymentDTO,
  type DeploymentEventDTO,
  environmentDeploymentOverridesSchema,
  type EnvironmentDeploymentOverrides,
  type ListDeploymentEventsQuery,
  type ListProjectDeploymentsQuery,
  type PaginatedDeploymentEventsResponse,
  type PaginatedDeploymentsResponse,
} from '@shipit/shared';
import type { DeploymentArtifact, DeploymentEvent } from '@prisma/client';
import { logger } from '../config/logger.js';
import {
  type GitHubSourceResolutionProvider,
  gitHubIntegration,
} from '../integrations/github/index.js';
import {
  assertDeploymentTransition,
  canTransitionDeploymentStatus,
  deploymentRepository,
  type DeploymentRepository,
  type DeploymentWithActors,
} from '../repositories/deployment.repository.js';
import { deploymentArtifactRepository } from '../repositories/deploymentArtifact.repository.js';
import { toDeploymentArtifactDTO } from './deploymentArtifact.service.js';
import { getRedisClient } from '../repositories/redis.js';
import { AppError, ConflictError, NotFoundError } from '../utils/errors.js';
import {
  secretEncryptionService,
  type SecretEncryptionProvider,
} from '../utils/secretEncryption.js';
import { publishDeploymentWakeup } from '../workers/deploymentWorker.js';

function parseBuildMetadata(raw: unknown): DeploymentBuildMetadata {
  const parsed = deploymentBuildMetadataSchema.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

function parseBuildOutputSummary(raw: unknown): DeploymentBuildOutputSummary | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const parsed = deploymentBuildOutputSummarySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function parseEnvironmentOverrides(raw: unknown): EnvironmentDeploymentOverrides {
  const parsed = environmentDeploymentOverridesSchema.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

function buildCreateRequestFingerprint(params: {
  projectId: string;
  environmentId: string;
  ref?: string;
}): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        projectId: params.projectId,
        environmentId: params.environmentId,
        ref: params.ref ?? null,
      }),
    )
    .digest('hex');
}

function toDeploymentDTO(
  record: DeploymentWithActors,
  artifactRecord: DeploymentArtifact | null = null,
): DeploymentDTO {
  return {
    id: record.id,
    projectId: record.projectId,
    environmentId: record.environmentId,
    environmentType: record.environmentType,
    environmentName: record.environmentName,
    environmentSlug: record.environmentSlug,
    projectGitHubRepositoryId: record.projectGitHubRepositoryId,
    githubInstallationId: record.githubInstallationId.toString(),
    githubRepositoryId: record.githubRepositoryId.toString(),
    repositoryOwner: record.repositoryOwner,
    repositoryName: record.repositoryName,
    repositoryFullName: record.repositoryFullName,
    repositoryHtmlUrl: record.repositoryHtmlUrl,
    repositoryIsPrivate: record.repositoryIsPrivate,
    repositoryDefaultBranch: record.repositoryDefaultBranch,
    gitRef: record.gitRef,
    commitSha: record.commitSha,
    commitMessage: record.commitMessage,
    status: record.status,
    statusReason: record.statusReason,
    attemptCount: record.attemptCount,
    maxAttempts: record.maxAttempts,
    workerId: record.workerId,
    failureCode: record.failureCode,
    failureMessage: record.failureMessage,
    buildLogs: record.buildLogs,
    buildLogsTruncated: record.buildLogsTruncated,
    buildDurationMs: record.buildDurationMs,
    outputSummary: parseBuildOutputSummary(record.outputSummary),
    artifact: artifactRecord ? toDeploymentArtifactDTO(artifactRecord) : null,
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
    environmentConfigOverrides: parseEnvironmentOverrides(record.environmentConfigOverrides),
    createdByUser: {
      id: record.createdByUser.id,
      name: record.createdByUser.name,
      email: record.createdByUser.email,
    },
    cancelledByUser: record.cancelledByUser
      ? {
          id: record.cancelledByUser.id,
          name: record.cancelledByUser.name,
          email: record.cancelledByUser.email,
        }
      : null,
    queuedAt: record.queuedAt.toISOString(),
    claimedAt: record.claimedAt ? record.claimedAt.toISOString() : null,
    startedAt: record.startedAt ? record.startedAt.toISOString() : null,
    cancelRequestedAt: record.cancelRequestedAt ? record.cancelRequestedAt.toISOString() : null,
    cancelledAt: record.cancelledAt ? record.cancelledAt.toISOString() : null,
    finishedAt: record.finishedAt ? record.finishedAt.toISOString() : null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function parseEventMetadata(
  raw: unknown,
): Record<string, string | number | boolean | null> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {};
  }
  const clean: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (
      typeof v === 'string' ||
      (typeof v === 'number' && Number.isFinite(v)) ||
      typeof v === 'boolean' ||
      v === null
    ) {
      clean[k] = v;
    }
  }
  return clean;
}

function toDeploymentEventDTO(record: DeploymentEvent): DeploymentEventDTO {
  return {
    id: record.id,
    deploymentId: record.deploymentId,
    projectId: record.projectId,
    sequence: record.sequence,
    type: record.type,
    actorType: record.actorType,
    actorUserId: record.actorUserId,
    workerId: record.workerId,
    message: record.message,
    metadata: parseEventMetadata(record.metadata),
    createdAt: record.createdAt.toISOString(),
  };
}

export interface CreateDeploymentServiceDeps {
  readonly repository?: DeploymentRepository;
  readonly sourceResolver?: GitHubSourceResolutionProvider;
  readonly encryptionProvider?: SecretEncryptionProvider;
}

export interface ResolvedDeploymentEnvironmentVariable {
  readonly key: string;
  readonly value: string;
  readonly isSecret: boolean;
}

export interface CreateDeploymentActionResult {
  readonly deployment: DeploymentDTO;
  readonly replayed: boolean;
}

export interface DeploymentService {
  createDeployment(
    projectId: string,
    actorUserId: string,
    input: CreateProjectDeploymentInput,
    headerIdempotencyKey?: string,
  ): Promise<CreateDeploymentActionResult>;
  listDeployments(
    projectId: string,
    query: ListProjectDeploymentsQuery,
  ): Promise<PaginatedDeploymentsResponse>;
  listEnvironmentDeployments(
    projectId: string,
    environmentId: string,
    query: ListProjectDeploymentsQuery,
  ): Promise<PaginatedDeploymentsResponse>;
  getDeployment(projectId: string, deploymentId: string): Promise<DeploymentDTO>;
  listDeploymentEvents(
    projectId: string,
    deploymentId: string,
    query: ListDeploymentEventsQuery,
  ): Promise<PaginatedDeploymentEventsResponse>;
  resolveDeploymentVariablesForExecution(
    projectId: string,
    deploymentId: string,
  ): Promise<ResolvedDeploymentEnvironmentVariable[]>;
  cancelDeployment(
    projectId: string,
    deploymentId: string,
    actorUserId: string,
    input?: CancelProjectDeploymentInput,
  ): Promise<DeploymentDTO>;
}

export { assertDeploymentTransition, canTransitionDeploymentStatus };

export function createDeploymentService(
  deps: CreateDeploymentServiceDeps = {},
): DeploymentService {
  const repository = deps.repository ?? deploymentRepository;
  const sourceResolver = deps.sourceResolver ?? gitHubIntegration.sourceResolutionService;
  const encryptionProvider = deps.encryptionProvider ?? secretEncryptionService;

  return {
    async createDeployment(
      projectId: string,
      actorUserId: string,
      input: CreateProjectDeploymentInput,
      headerIdempotencyKey?: string,
    ): Promise<CreateDeploymentActionResult> {
      const idempotencyKey = input.idempotencyKey ?? headerIdempotencyKey ?? null;
      const requestFingerprint = idempotencyKey
        ? buildCreateRequestFingerprint({
            projectId,
            environmentId: input.environmentId,
            ref: input.ref,
          })
        : null;

      try {
        // Pre-flight lookup strictly outside database locks before making GitHub API calls
        const ctx = await repository.findCreationContext(
          projectId,
          input.environmentId,
          idempotencyKey,
        );

        if (ctx.existingByIdempotencyKey) {
          if (ctx.existingByIdempotencyKey.requestFingerprint !== requestFingerprint) {
            throw new ConflictError(
              'Idempotency key has already been used with a different deployment configuration',
              'IDEMPOTENCY_KEY_CONFLICT',
            );
          }

          return {
            deployment: toDeploymentDTO(ctx.existingByIdempotencyKey),
            replayed: true,
          };
        }

        if (!ctx.environment) {
          throw new NotFoundError('Environment not found', 'ENVIRONMENT_NOT_FOUND');
        }

        if (!ctx.link) {
          throw new ConflictError(
            'Project must have a linked GitHub installation before creating a deployment',
            'PROJECT_GITHUB_INSTALLATION_NOT_LINKED',
          );
        }

        if (ctx.link.status !== 'ACTIVE') {
          throw new ConflictError(
            'Linked GitHub installation is not active and cannot create deployments',
            'GITHUB_INSTALLATION_NOT_ACTIVE',
          );
        }

        if (!ctx.selectedRepository) {
          throw new ConflictError(
            'Project must have a selected GitHub repository before creating a deployment',
            'PROJECT_GITHUB_REPOSITORY_NOT_SELECTED',
          );
        }

        if (ctx.selectedRepository.syncStatus !== 'ACTIVE') {
          throw new ConflictError(
            `Selected repository status '${ctx.selectedRepository.syncStatus}' is not eligible for deployment`,
            'GITHUB_REPOSITORY_NOT_DEPLOYABLE',
          );
        }

        const preferredRef = input.ref ?? ctx.environment.branch ?? null;

        const resolvedSource = await sourceResolver.resolveDeploymentSource({
          shipitUserId: ctx.link.connectedByUserId,
          installationId: ctx.link.githubInstallationId,
          repositoryId: ctx.selectedRepository.githubRepositoryId,
          requestedRef: preferredRef,
        });

        const persisted = await repository.createDeploymentSafely({
          projectId,
          actorUserId,
          environmentId: ctx.environment.id,
          expectedLinkId: ctx.link.linkId,
          expectedInstallationDbId: ctx.link.installationDbId,
          expectedGithubInstallationId: ctx.link.githubInstallationId,
          expectedConnectedByUserId: ctx.link.connectedByUserId,
          expectedSelectedRepoRowId: ctx.selectedRepository.id,
          expectedGithubRepositoryId: ctx.selectedRepository.githubRepositoryId,
          idempotencyKey,
          requestFingerprint,
          encryptionProvider,
          source: {
            repositoryOwner: resolvedSource.repository.ownerLogin,
            repositoryName: resolvedSource.repository.name,
            repositoryFullName: resolvedSource.repository.fullName,
            repositoryHtmlUrl: resolvedSource.repository.htmlUrl,
            repositoryIsPrivate: resolvedSource.repository.isPrivate,
            repositoryDefaultBranch: resolvedSource.repository.defaultBranch,
            gitRef: resolvedSource.gitRef,
            commitSha: resolvedSource.commitSha,
            commitMessage: resolvedSource.commitMessage,
          },
        });

        logger.info(
          {
            projectId,
            deploymentId: persisted.deployment.id,
            environmentId: persisted.deployment.environmentId,
            githubRepositoryId: persisted.deployment.githubRepositoryId.toString(),
            gitRef: persisted.deployment.gitRef,
            commitSha: persisted.deployment.commitSha,
            status: persisted.deployment.status,
            replayed: persisted.replayed,
          },
          persisted.replayed
            ? 'Replayed idempotent queued deployment request'
            : 'Created queued deployment snapshot',
        );

        if (!persisted.replayed) {
          void publishDeploymentWakeup(getRedisClient());
        }

        return {
          deployment: toDeploymentDTO(persisted.deployment),
          replayed: persisted.replayed,
        };
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to create deployment',
          500,
          'DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async listDeployments(
      projectId: string,
      query: ListProjectDeploymentsQuery,
    ): Promise<PaginatedDeploymentsResponse> {
      try {
        const result = await repository.listByProjectId({
          projectId,
          page: query.page,
          limit: query.limit,
          environmentId: query.environmentId,
          status: query.status,
        });

        const totalPages = result.total === 0 ? 1 : Math.ceil(result.total / query.limit);
        const isBeyondRange = query.page > totalPages;
        const artifactsByDeployment =
          await deploymentArtifactRepository.findLatestDisplayArtifactsByDeploymentIds(
            projectId,
            result.items.map((item) => item.id),
          );

        return {
          items: result.items.map((item) =>
            toDeploymentDTO(item, artifactsByDeployment.get(item.id) ?? null),
          ),
          pagination: {
            page: query.page,
            limit: query.limit,
            total: result.total,
            totalPages,
            hasNextPage: !isBeyondRange && query.page < totalPages,
            hasPreviousPage: result.total > 0 && !isBeyondRange && query.page > 1,
          },
        };
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to retrieve project deployments',
          500,
          'DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async listEnvironmentDeployments(
      projectId: string,
      environmentId: string,
      query: ListProjectDeploymentsQuery,
    ): Promise<PaginatedDeploymentsResponse> {
      try {
        const exists = await repository.findEnvironmentExists(projectId, environmentId);
        if (!exists) {
          throw new NotFoundError('Environment not found', 'ENVIRONMENT_NOT_FOUND');
        }

        return await this.listDeployments(projectId, {
          ...query,
          environmentId,
        });
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to retrieve environment deployments',
          500,
          'DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async getDeployment(projectId: string, deploymentId: string): Promise<DeploymentDTO> {
      try {
        const record = await repository.findByIdAndProjectId(projectId, deploymentId);
        if (!record) {
          throw new NotFoundError('Deployment not found', 'DEPLOYMENT_NOT_FOUND');
        }
        const artifact = await deploymentArtifactRepository.findDisplayArtifactByDeploymentId(
          projectId,
          deploymentId,
        );
        return toDeploymentDTO(record, artifact);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to retrieve deployment',
          500,
          'DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    async listDeploymentEvents(
      projectId: string,
      deploymentId: string,
      query: ListDeploymentEventsQuery,
    ): Promise<PaginatedDeploymentEventsResponse> {
      try {
        const record = await repository.findByIdAndProjectId(projectId, deploymentId);
        if (!record) {
          throw new NotFoundError('Deployment not found', 'DEPLOYMENT_NOT_FOUND');
        }

        const result = await repository.listEventsByDeploymentId({
          projectId,
          deploymentId,
          page: query.page,
          limit: query.limit,
        });

        const totalPages = result.total === 0 ? 1 : Math.ceil(result.total / query.limit);
        const isBeyondRange = query.page > totalPages;

        return {
          items: result.items.map(toDeploymentEventDTO),
          pagination: {
            page: query.page,
            limit: query.limit,
            total: result.total,
            totalPages,
            hasNextPage: !isBeyondRange && query.page < totalPages,
            hasPreviousPage: result.total > 0 && !isBeyondRange && query.page > 1,
          },
        };
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to retrieve deployment events',
          500,
          'DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },

    /**
     * Internal server-only resolver for future execution runners.
     * Decrypts the immutable deployment-scoped snapshot directly without consulting
     * mutable ProjectEnvironmentVariable records; never exposed on HTTP deployment routes.
     */
    async resolveDeploymentVariablesForExecution(
      projectId: string,
      deploymentId: string,
    ): Promise<ResolvedDeploymentEnvironmentVariable[]> {
      const deployment = await repository.findByIdAndProjectId(projectId, deploymentId);
      if (!deployment) {
        throw new NotFoundError('Deployment not found', 'DEPLOYMENT_NOT_FOUND');
      }

      const snapshots = await repository.findVariableSnapshotsByDeploymentId(projectId, deploymentId);
      return snapshots.map((item) => ({
        key: item.key,
        isSecret: item.isSecret,
        value: encryptionProvider.decrypt(
          {
            encryptedValue: item.encryptedValue,
            encryptionKeyId: item.encryptionKeyId,
          },
          {
            kind: 'deployment-env-var',
            projectId,
            deploymentId,
            key: item.key,
          },
        ),
      }));
    },

    async cancelDeployment(
      projectId: string,
      deploymentId: string,
      actorUserId: string,
      input: CancelProjectDeploymentInput = {},
    ): Promise<DeploymentDTO> {
      try {
        const result = await repository.cancelDeploymentSafely({
          projectId,
          deploymentId,
          actorUserId,
          reason: input.reason,
        });

        logger.info(
          {
            projectId,
            deploymentId: result.deployment.id,
            status: result.deployment.status,
            alreadyCancelled: result.alreadyCancelled,
          },
          result.alreadyCancelled
            ? 'Repeated deployment cancellation handled idempotently'
            : 'Cancelled queued deployment',
        );

        const existingArtifact = await deploymentArtifactRepository.findDisplayArtifactByDeploymentId(
          projectId,
          result.deployment.id,
        );

        return toDeploymentDTO(result.deployment, existingArtifact);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to cancel deployment',
          500,
          'DEPLOYMENT_OPERATION_FAILED',
        );
      }
    },
  };
}

export const deploymentService = createDeploymentService();

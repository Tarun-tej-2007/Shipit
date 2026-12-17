import type {
  ProjectGitHubRepositoryConnectionDTO,
  ProjectGitHubRepositorySyncOutcome,
  ProjectGitHubRepositorySyncResponseDTO,
  ProjectGitHubRepositorySyncStatus,
  ProjectGitHubRepositorySyncTelemetryDTO,
  SelectedProjectGitHubRepositoryDTO,
} from '@shipit/shared';
import type { ProjectGitHubRepository } from '@prisma/client';
import { logger } from '../config/logger.js';
import {
  DEFAULT_SYNC_MAX_DURATION_MS,
  executeWithSyncRetry,
  getSafeSyncFailureMessage,
  getSyncRetryFailureMetadata,
  GitHubApiError,
  gitHubIntegration,
  isSyncInProgressStale,
  parseGitHubSyncFailureCode,
  resolveRemainingRequestTimeoutMs,
  STALE_SYNC_IN_PROGRESS_THRESHOLD_MS,
  type GitHubRepositoryDiscoveryProvider,
  type GitHubRepositorySummary,
  type SyncRetryExecutionOptions,
} from '../integrations/github/index.js';
import {
  projectGitHubRepositoryRepository,
  type ProjectGitHubRepositoryRepository,
} from '../repositories/projectGitHubRepository.repository.js';
import { AppError, ConflictError, NotFoundError } from '../utils/errors.js';

function deriveRepositorySyncStatus(
  repo: GitHubRepositorySummary,
): ProjectGitHubRepositorySyncStatus {
  if (repo.disabled) {
    return 'DISABLED';
  }
  if (repo.archived) {
    return 'ARCHIVED';
  }
  return 'ACTIVE';
}

function toSelectedProjectGitHubRepositoryDTO(
  record: ProjectGitHubRepository,
): SelectedProjectGitHubRepositoryDTO {
  return {
    id: record.githubRepositoryId.toString(),
    name: record.name,
    fullName: record.fullName,
    ownerLogin: record.ownerLogin,
    ownerType: record.ownerType,
    description: record.description,
    isPrivate: record.isPrivate,
    defaultBranch: record.defaultBranch,
    htmlUrl: record.htmlUrl,
    archived: record.archived,
    disabled: record.disabled,
    syncStatus: record.syncStatus,
  };
}

function toSyncTelemetryDTO(
  record: ProjectGitHubRepository,
): ProjectGitHubRepositorySyncTelemetryDTO {
  const lastErrorCode = parseGitHubSyncFailureCode(record.lastSyncErrorCode);
  const canRetryInLifecycle =
    record.syncStatus !== 'INSTALLATION_INACTIVE' && record.syncStatus !== 'DELETED';

  return {
    state: record.syncOperationState,
    lastAttemptAt: record.lastSyncAttemptAt ? record.lastSyncAttemptAt.toISOString() : null,
    lastSuccessfulAt: record.lastSyncSucceededAt ? record.lastSyncSucceededAt.toISOString() : null,
    lastFailedAt: record.lastSyncFailedAt ? record.lastSyncFailedAt.toISOString() : null,
    lastErrorCode,
    lastErrorMessage: getSafeSyncFailureMessage(lastErrorCode),
    retryable:
      record.syncOperationState === 'FAILED' && record.syncRetryable && canRetryInLifecycle,
    attemptCount: record.lastSyncAttemptCount,
  };
}

function toProjectGitHubRepositoryConnectionDTO(
  projectId: string,
  record: ProjectGitHubRepository | null,
): ProjectGitHubRepositoryConnectionDTO {
  if (!record) {
    return {
      projectId,
      selected: false,
      repository: null,
      selectedByUserId: null,
      selectedAt: null,
      sync: null,
    };
  }

  return {
    projectId: record.projectId,
    selected: true,
    repository: toSelectedProjectGitHubRepositoryDTO(record),
    selectedByUserId: record.selectedByUserId,
    selectedAt: record.lastSyncedAt.toISOString(),
    sync: toSyncTelemetryDTO(record),
  };
}

function toProjectGitHubRepositorySyncResponseDTO(
  record: ProjectGitHubRepository,
  outcome: ProjectGitHubRepositorySyncOutcome,
): ProjectGitHubRepositorySyncResponseDTO {
  const synced = outcome === 'SYNCED';
  return {
    projectId: record.projectId,
    synced,
    outcome,
    message: synced
      ? 'Repository metadata synchronized successfully'
      : 'Selected repository is no longer accessible under the linked GitHub installation; last known metadata was preserved',
    repository: toSelectedProjectGitHubRepositoryDTO(record),
    selectedByUserId: record.selectedByUserId,
    selectedAt: record.lastSyncedAt.toISOString(),
    lastSyncedAt: record.lastSyncedAt.toISOString(),
    sync: toSyncTelemetryDTO(record),
  };
}

export interface CreateProjectGitHubRepositoryServiceDeps {
  readonly repository?: ProjectGitHubRepositoryRepository;
  readonly repositoryDiscoveryService?: GitHubRepositoryDiscoveryProvider;
  readonly retryOptions?: SyncRetryExecutionOptions;
  readonly staleInProgressThresholdMs?: number;
  readonly nowFn?: () => number;
}

export interface ProjectGitHubRepositoryService {
  getSelectedRepository(projectId: string): Promise<ProjectGitHubRepositoryConnectionDTO>;
  selectRepository(
    projectId: string,
    actorUserId: string,
    repositoryId: bigint,
  ): Promise<ProjectGitHubRepositoryConnectionDTO>;
  syncSelectedRepository(
    projectId: string,
    actorUserId: string,
  ): Promise<ProjectGitHubRepositorySyncResponseDTO>;
  clearSelectedRepository(
    projectId: string,
    actorUserId: string,
  ): Promise<ProjectGitHubRepositoryConnectionDTO>;
}

export function createProjectGitHubRepositoryService(
  deps: CreateProjectGitHubRepositoryServiceDeps = {},
): ProjectGitHubRepositoryService {
  const repository = deps.repository ?? projectGitHubRepositoryRepository;
  const discoveryService =
    deps.repositoryDiscoveryService ?? gitHubIntegration.repositoryDiscoveryService;
  const retryOptions = deps.retryOptions;
  const staleThresholdMs =
    deps.staleInProgressThresholdMs ?? STALE_SYNC_IN_PROGRESS_THRESHOLD_MS;
  const nowFn = deps.nowFn ?? Date.now;
  // Cap maximum request-level sync duration strictly below the stale lease threshold
  // so legitimate multi-page retries cannot outlive the lease and be reclaimed mid-flight.
  const maxSafeSyncDurationMs = Math.max(1, Math.floor(staleThresholdMs * 0.75));
  const boundedMaxTotalDurationMs = Math.min(
    retryOptions?.maxTotalDurationMs ?? DEFAULT_SYNC_MAX_DURATION_MS,
    maxSafeSyncDurationMs,
  );
  const inFlightManualSyncs = new Map<string, Promise<ProjectGitHubRepositorySyncResponseDTO>>();

  return {
    async getSelectedRepository(
      projectId: string,
    ): Promise<ProjectGitHubRepositoryConnectionDTO> {
      try {
        let record = await repository.findByProjectId(projectId);
        if (
          record &&
          record.syncOperationState === 'IN_PROGRESS' &&
          isSyncInProgressStale(record.lastSyncAttemptAt, nowFn(), staleThresholdMs)
        ) {
          const recovered = await repository.recoverAbandonedSyncIfStaleSafely({
            projectId,
            expectedRepoRowId: record.id,
            expectedSyncOperationId: record.syncOperationId,
            expectedLastSyncedAtMs:
              record.lastSyncedAt instanceof Date ? record.lastSyncedAt.getTime() : null,
            staleThresholdMs,
            nowFn,
          });
          if (recovered) {
            logger.warn(
              {
                projectId,
                repositorySelectionId: recovered.id,
                installationId: recovered.githubInstallationId.toString(),
                syncSource: 'recovery',
                outcome: 'recovered_abandoned_sync',
                errorCategory: 'SYNC_INTERRUPTED',
                retryable: recovered.syncRetryable,
              },
              'Recovered abandoned IN_PROGRESS repository synchronization',
            );
            record = recovered;
          } else {
            record = await repository.findByProjectId(projectId);
          }
        }
        return toProjectGitHubRepositoryConnectionDTO(projectId, record);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to retrieve project GitHub repository selection',
          500,
          'PROJECT_GITHUB_OPERATION_FAILED',
        );
      }
    },

    async selectRepository(
      projectId: string,
      actorUserId: string,
      repositoryId: bigint,
    ): Promise<ProjectGitHubRepositoryConnectionDTO> {
      try {
        // Step 1 & 2: Read linked installation context outside any database lock
        const linkedContext = await repository.findLinkedInstallationContext(projectId);
        if (!linkedContext) {
          throw new ConflictError(
            'Project must have a linked GitHub installation before selecting a repository',
            'PROJECT_GITHUB_INSTALLATION_NOT_LINKED',
          );
        }

        if (linkedContext.connectedByUserId !== actorUserId) {
          throw new NotFoundError(
            'GitHub installation not found',
            'GITHUB_INSTALLATION_NOT_FOUND',
          );
        }

        if (linkedContext.status !== 'ACTIVE') {
          throw new ConflictError(
            'Only ACTIVE GitHub installations support selecting a repository',
            'GITHUB_INSTALLATION_NOT_ACTIVE',
          );
        }

        // Step 3: Verify repository membership & fetch authoritative metadata from GitHub
        const verifiedRepo = await discoveryService.findInstallationRepositoryById(
          actorUserId,
          linkedContext.githubInstallationId,
          repositoryId,
        );

        if (!verifiedRepo || verifiedRepo.id !== repositoryId) {
          throw new NotFoundError(
            'GitHub repository is not accessible under the linked installation',
            'GITHUB_REPOSITORY_NOT_ACCESSIBLE',
          );
        }

        // Steps 4-12: Revalidate project, lock installation/link rows, and upsert atomically
        const saved = await repository.selectRepositorySafely({
          projectId,
          actorUserId,
          expectedLinkId: linkedContext.linkId,
          expectedInstallationDbId: linkedContext.installationDbId,
          repository: {
            githubInstallationId: linkedContext.githubInstallationId,
            githubRepositoryId: verifiedRepo.id,
            ownerLogin: verifiedRepo.ownerLogin,
            ownerType: verifiedRepo.ownerType,
            name: verifiedRepo.name,
            fullName: verifiedRepo.fullName,
            description: verifiedRepo.description,
            isPrivate: verifiedRepo.isPrivate,
            defaultBranch: verifiedRepo.defaultBranch,
            htmlUrl: verifiedRepo.htmlUrl,
            archived: verifiedRepo.archived,
            disabled: verifiedRepo.disabled,
            syncStatus: deriveRepositorySyncStatus(verifiedRepo),
          },
        });

        return toProjectGitHubRepositoryConnectionDTO(projectId, saved);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to select GitHub repository for project',
          500,
          'PROJECT_GITHUB_OPERATION_FAILED',
        );
      }
    },

    async syncSelectedRepository(
      projectId: string,
      actorUserId: string,
    ): Promise<ProjectGitHubRepositorySyncResponseDTO> {
      try {
        // Pre-flight read outside any database lock
        const { link, selectedRepository } = await repository.findSyncContext(projectId);
        if (!link) {
          throw new ConflictError(
            'Project must have a linked GitHub installation before synchronizing repository metadata',
            'PROJECT_GITHUB_INSTALLATION_NOT_LINKED',
          );
        }

        if (!selectedRepository) {
          throw new ConflictError(
            'Project does not have a selected GitHub repository to synchronize',
            'PROJECT_GITHUB_REPOSITORY_NOT_SELECTED',
          );
        }

        if (link.connectedByUserId !== actorUserId) {
          throw new NotFoundError(
            'GitHub installation not found',
            'GITHUB_INSTALLATION_NOT_FOUND',
          );
        }

        if (link.status !== 'ACTIVE') {
          throw new ConflictError(
            'Only ACTIVE GitHub installations support synchronizing repository metadata',
            'GITHUB_INSTALLATION_NOT_ACTIVE',
          );
        }

        if (selectedRepository.syncStatus === 'DELETED') {
          throw new ConflictError(
            'Selected repository was deleted on GitHub and cannot be synchronized',
            'PROJECT_GITHUB_REPOSITORY_DELETED',
          );
        }

        // Single-flight coalescing avoids duplicate upstream bursts / retry storms for identical concurrent requests
        const inFlightKey = `${projectId}:${selectedRepository.id}:${selectedRepository.githubRepositoryId.toString()}:${actorUserId}`;
        const existingExecution = inFlightManualSyncs.get(inFlightKey);
        if (existingExecution) {
          return await existingExecution;
        }

        const runSync = (async (): Promise<ProjectGitHubRepositorySyncResponseDTO> => {
          const startedAtMs = nowFn();
          let markedInProgress = false;
          let syncOperationId: string | undefined;
          let baselineLastSyncedAtMs: number | null =
            selectedRepository.lastSyncedAt instanceof Date
              ? selectedRepository.lastSyncedAt.getTime()
              : null;

          try {
            const markResult = await repository.markSyncInProgressSafely({
              projectId,
              actorUserId,
              expectedRepoRowId: selectedRepository.id,
              expectedLinkId: link.linkId,
              expectedInstallationDbId: link.installationDbId,
              expectedGithubInstallationId: link.githubInstallationId,
              expectedGithubRepositoryId: selectedRepository.githubRepositoryId,
              staleThresholdMs,
              nowFn,
            });
            baselineLastSyncedAtMs = markResult.baselineLastSyncedAtMs;
            syncOperationId = markResult.syncOperationId;
            markedInProgress = true;

            const retryResult = await executeWithSyncRetry({
              logContext: {
                projectId,
                repositorySelectionId: selectedRepository.id,
                installationId: link.githubInstallationId,
                syncSource: 'manual',
              },
              options: {
                nowFn,
                ...retryOptions,
                maxTotalDurationMs: boundedMaxTotalDurationMs,
              },
              operation: async (_attempt, timeoutOptions) => {
                resolveRemainingRequestTimeoutMs(timeoutOptions);
                const lookup = await discoveryService.inspectInstallationRepositoryById(
                  actorUserId,
                  link.githubInstallationId,
                  selectedRepository.githubRepositoryId,
                  timeoutOptions,
                );

                if (!lookup.repository && lookup.truncated) {
                  throw new GitHubApiError(
                    'Unable to verify repository membership because installation repository discovery exceeded the page cap',
                    502,
                    502,
                    [],
                    undefined,
                    { failureCategory: 'DISCOVERY_TRUNCATED' },
                  );
                }

                return lookup;
              },
            });

            const lookup = retryResult.value;
            const outcome: ProjectGitHubRepositorySyncOutcome = lookup.repository
              ? 'SYNCED'
              : 'INACCESSIBLE';

            const updated = await repository.syncRepositorySafely({
              projectId,
              actorUserId,
              expectedRepoRowId: selectedRepository.id,
              expectedLinkId: link.linkId,
              expectedInstallationDbId: link.installationDbId,
              expectedGithubInstallationId: link.githubInstallationId,
              expectedGithubRepositoryId: selectedRepository.githubRepositoryId,
              expectedLastSyncedAtMs: baselineLastSyncedAtMs,
              expectedSyncOperationId: syncOperationId,
              attemptCount: retryResult.attemptCount,
              update: lookup.repository
                ? {
                    mode: 'synced',
                    repository: {
                      githubInstallationId: link.githubInstallationId,
                      githubRepositoryId: lookup.repository.id,
                      ownerLogin: lookup.repository.ownerLogin,
                      ownerType: lookup.repository.ownerType,
                      name: lookup.repository.name,
                      fullName: lookup.repository.fullName,
                      description: lookup.repository.description,
                      isPrivate: lookup.repository.isPrivate,
                      defaultBranch: lookup.repository.defaultBranch,
                      htmlUrl: lookup.repository.htmlUrl,
                      archived: lookup.repository.archived,
                      disabled: lookup.repository.disabled,
                      syncStatus: deriveRepositorySyncStatus(lookup.repository),
                    },
                  }
                : { mode: 'inaccessible' },
            });

            logger.info(
              {
                projectId,
                repositorySelectionId: updated.id,
                installationId: link.githubInstallationId.toString(),
                syncSource: 'manual',
                attempt: retryResult.attemptCount,
                durationMs: Math.max(0, nowFn() - startedAtMs),
                outcome,
                syncStatus: updated.syncStatus,
                syncOperationState: updated.syncOperationState,
              },
              'Completed manual GitHub repository synchronization',
            );

            return toProjectGitHubRepositorySyncResponseDTO(updated, outcome);
          } catch (error) {
            const { attemptCount, classified } = getSyncRetryFailureMetadata(error);

            if (markedInProgress) {
              try {
                await repository.recordSyncFailureSafely({
                  projectId,
                  expectedRepoRowId: selectedRepository.id,
                  expectedGithubRepositoryId: selectedRepository.githubRepositoryId,
                  expectedLastSyncedAtMs: baselineLastSyncedAtMs,
                  expectedSyncOperationId: syncOperationId,
                  errorCode: classified.category,
                  retryable: classified.retryable,
                  attemptCount,
                });
              } catch (persistFailureErr) {
                logger.warn(
                  {
                    projectId,
                    repositorySelectionId: selectedRepository.id,
                    installationId: link.githubInstallationId.toString(),
                    syncSource: 'manual',
                    errorName:
                      persistFailureErr instanceof Error ? persistFailureErr.name : 'UnknownError',
                  },
                  'Failed to persist synchronization failure telemetry',
                );
              }
            }

            logger.warn(
              {
                projectId,
                repositorySelectionId: selectedRepository.id,
                installationId: link.githubInstallationId.toString(),
                syncSource: 'manual',
                attempt: attemptCount,
                durationMs: Math.max(0, nowFn() - startedAtMs),
                outcome: 'failed',
                errorCategory: classified.category,
                retryable: classified.retryable,
              },
              'Manual GitHub repository synchronization failed',
            );

            throw error;
          }
        })();

        inFlightManualSyncs.set(inFlightKey, runSync);
        try {
          return await runSync;
        } finally {
          if (inFlightManualSyncs.get(inFlightKey) === runSync) {
            inFlightManualSyncs.delete(inFlightKey);
          }
        }
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to synchronize project GitHub repository metadata',
          500,
          'PROJECT_GITHUB_OPERATION_FAILED',
        );
      }
    },

    async clearSelectedRepository(
      projectId: string,
      actorUserId: string,
    ): Promise<ProjectGitHubRepositoryConnectionDTO> {
      try {
        await repository.clearSelectionByProjectId(projectId, actorUserId);
        return toProjectGitHubRepositoryConnectionDTO(projectId, null);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to remove project GitHub repository selection',
          500,
          'PROJECT_GITHUB_OPERATION_FAILED',
        );
      }
    },
  };
}

export const projectGitHubRepositoryService = createProjectGitHubRepositoryService();

import crypto from 'node:crypto';
import type { Deployment } from '@prisma/client';
import {
  deploymentBuildMetadataSchema,
  environmentDeploymentOverridesSchema,
} from '@shipit/shared';
import type { Redis } from 'ioredis';
import type { ArtifactStorageConfig, ArtifactStorageEnv } from '../config/artifactStorage.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { deploymentArtifactRepository } from '../repositories/deploymentArtifact.repository.js';
import {
  deploymentWorkerRepository,
  type DeploymentWorkerRepository,
} from '../repositories/deploymentWorker.repository.js';
import {
  type ArtifactStorageProvider,
  buildArtifactObjectKey,
  resolveConfiguredArtifactStorage,
} from '../services/artifactStorage.js';
import {
  deploymentService,
  type ResolvedDeploymentEnvironmentVariable,
} from '../services/deployment.service.js';
import { createDeploymentArtifactService } from '../services/deploymentArtifact.service.js';
import {
  type DeploymentArtifactReservationCapability,
  type DeploymentExecutionContext,
  type DeploymentExecutionResult,
  type DeploymentExecutor,
  unconfiguredDeploymentExecutor,
} from './deploymentExecutor.js';
import { HttpDockerSandboxClient } from './dockerClient.js';
import {
  createSandboxedDeploymentExecutor,
  reconcileOrphanedSandboxContainers,
} from './sandboxDeploymentExecutor.js';

export const DEFAULT_WORKER_LEASE_DURATION_MS = 30_000;
export const DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS = 10_000;
export const DEFAULT_WORKER_POLL_INTERVAL_MS = 2_000;
export const DEPLOYMENT_WAKEUP_CHANNEL = 'shipit:deployments:queued';

export type DeploymentVariableSnapshotResolver = (
  projectId: string,
  deploymentId: string,
) => Promise<ResolvedDeploymentEnvironmentVariable[]>;

export interface CreateDeploymentWorkerOptions {
  readonly workerId?: string;
  readonly executor?: DeploymentExecutor;
  readonly workerRepository?: DeploymentWorkerRepository;
  readonly variableResolver?: DeploymentVariableSnapshotResolver;
  readonly leaseDurationMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly pollIntervalMs?: number;
  readonly projectId?: string;
  readonly redisSubscriber?: Redis | null;
  readonly orphanReconciler?: () => Promise<number>;
  readonly artifactStorageEnv?: ArtifactStorageEnv;
  readonly artifactStorageProvider?: ArtifactStorageProvider | null;
  readonly artifactStorageConfig?: ArtifactStorageConfig | null;
  readonly artifactReconciler?: () => Promise<number>;
}

export interface RunWorkerCycleResult {
  readonly processed: boolean;
  readonly deploymentId: string | null;
}

export interface DeploymentWorker {
  readonly workerId: string;
  readonly leaseDurationMs: number;
  readonly heartbeatIntervalMs: number;
  readonly pollIntervalMs: number;
  isRunning(): boolean;
  start(): void;
  stop(): Promise<void>;
  notifyWakeup(): void;
  runOnce(): Promise<RunWorkerCycleResult>;
}

function buildExecutionContext(params: {
  deployment: Deployment;
  workerId: string;
  environmentVariables: ReadonlyArray<ResolvedDeploymentEnvironmentVariable>;
  abortSignal: AbortSignal;
  artifactReservation?: DeploymentArtifactReservationCapability;
}): DeploymentExecutionContext {
  const { deployment } = params;
  const parsedMetadata = deploymentBuildMetadataSchema.safeParse(deployment.buildMetadata);
  const parsedOverrides = environmentDeploymentOverridesSchema.safeParse(
    deployment.environmentConfigOverrides,
  );

  return {
    deploymentId: deployment.id,
    projectId: deployment.projectId,
    workerId: params.workerId,
    attemptCount: deployment.attemptCount,
    maxAttempts: deployment.maxAttempts,
    environment: {
      id: deployment.environmentId,
      type: deployment.environmentType,
      name: deployment.environmentName,
      slug: deployment.environmentSlug,
    },
    source: {
      githubInstallationId: deployment.githubInstallationId,
      githubRepositoryId: deployment.githubRepositoryId,
      repositoryOwner: deployment.repositoryOwner,
      repositoryName: deployment.repositoryName,
      repositoryFullName: deployment.repositoryFullName,
      repositoryHtmlUrl: deployment.repositoryHtmlUrl,
      repositoryIsPrivate: deployment.repositoryIsPrivate,
      gitRef: deployment.gitRef,
      commitSha: deployment.commitSha,
    },
    config: {
      framework: deployment.framework,
      runtime: deployment.runtime,
      runtimeVersion: deployment.runtimeVersion,
      packageManager: deployment.packageManager,
      installCommand: deployment.installCommand,
      buildCommand: deployment.buildCommand,
      startCommand: deployment.startCommand,
      rootDirectory: deployment.rootDirectory,
      outputDirectory: deployment.outputDirectory,
      buildMetadata: parsedMetadata.success ? parsedMetadata.data : {},
      environmentConfigOverrides: parsedOverrides.success ? parsedOverrides.data : {},
    },
    environmentVariables: params.environmentVariables,
    abortSignal: params.abortSignal,
    ...(params.artifactReservation ? { artifactReservation: params.artifactReservation } : {}),
  };
}

/**
 * Publishes a best-effort Redis wake-up nudge when a deployment enters QUEUED.
 * PostgreSQL remains strictly authoritative; failures here do not affect correctness.
 */
export async function publishDeploymentWakeup(redis: Redis | null): Promise<void> {
  if (!redis || redis.status === 'end') {
    return;
  }
  try {
    await redis.publish(DEPLOYMENT_WAKEUP_CHANNEL, 'queued');
  } catch {
    // Non-fatal: polling recovers even if pub/sub fails
  }
}

export function createDeploymentWorker(options: CreateDeploymentWorkerOptions = {}): DeploymentWorker {
  const workerId =
    options.workerId?.trim() || `shipit-worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const configuredArtifactStorage = resolveConfiguredArtifactStorage(
    options.artifactStorageEnv ?? env.artifactStorage,
  );
  const artifactStorageProvider =
    options.artifactStorageProvider !== undefined
      ? options.artifactStorageProvider
      : (configuredArtifactStorage?.provider ?? null);
  const artifactStorageConfig =
    options.artifactStorageConfig !== undefined
      ? options.artifactStorageConfig
      : (configuredArtifactStorage?.config ?? null);
  const executor =
    options.executor ??
    (env.buildSandbox.enabled
      ? createSandboxedDeploymentExecutor({
          sandboxEnv: env.buildSandbox,
          artifactStorageProvider,
          artifactStorageConfig,
        })
      : unconfiguredDeploymentExecutor);
  const orphanReconciler =
    options.orphanReconciler ??
    (env.buildSandbox.enabled && env.buildSandbox.config && !options.executor
      ? () =>
          reconcileOrphanedSandboxContainers({
            dockerClient: new HttpDockerSandboxClient({
              dockerHost: env.buildSandbox.config!.dockerHost,
              tlsVerify: env.buildSandbox.config!.dockerTlsVerify,
              certPath: env.buildSandbox.config!.dockerCertPath,
            }),
          })
      : undefined);
  const artifactReconciler =
    options.artifactReconciler ??
    (artifactStorageProvider
      ? async () => {
          const summary = await createDeploymentArtifactService({
            storageProvider: artifactStorageProvider,
            ...(artifactStorageConfig
              ? {
                  cleanupGraceMs: artifactStorageConfig.cleanupGraceMs,
                  uploadTimeoutMs: artifactStorageConfig.uploadTimeoutMs,
                }
              : {}),
          }).reconcileOrphanedAndExpiredArtifacts();
          return (
            summary.deletedObjects +
            summary.tombstonePassesCompleted +
            summary.staleTempFilesRemoved
          );
        }
      : undefined);
  const workerRepository = options.workerRepository ?? deploymentWorkerRepository;
  const variableResolver =
    options.variableResolver ??
    ((projectId: string, deploymentId: string) =>
      deploymentService.resolveDeploymentVariablesForExecution(projectId, deploymentId));
  const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_WORKER_LEASE_DURATION_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_WORKER_POLL_INTERVAL_MS;

  if (leaseDurationMs <= 0 || heartbeatIntervalMs <= 0 || pollIntervalMs <= 0) {
    throw new Error('Worker leaseDurationMs, heartbeatIntervalMs, and pollIntervalMs must be > 0');
  }

  // Enforce a safe margin so at least two heartbeat cycles fit within each lease window
  if (heartbeatIntervalMs >= Math.floor(leaseDurationMs / 2)) {
    throw new Error(
      `Unsafe heartbeat configuration: heartbeatIntervalMs (${heartbeatIntervalMs}) must be strictly less than half of leaseDurationMs (${leaseDurationMs})`,
    );
  }

  let running = false;
  let stopRequested = false;
  let activeLoopPromise: Promise<void> | null = null;
  let inFlightExecutionPromise: Promise<RunWorkerCycleResult> | null = null;
  let wakeupTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeupResolve: (() => void) | null = null;

  function triggerWakeup(): void {
    if (wakeupTimer) {
      clearTimeout(wakeupTimer);
      wakeupTimer = null;
    }
    if (wakeupResolve) {
      const resolve = wakeupResolve;
      wakeupResolve = null;
      resolve();
    }
  }

  function waitForNextCycle(): Promise<void> {
    if (stopRequested) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      wakeupResolve = resolve;
      wakeupTimer = setTimeout(() => {
        wakeupTimer = null;
        if (wakeupResolve === resolve) {
          wakeupResolve = null;
        }
        resolve();
      }, pollIntervalMs);
    });
  }

  async function executeSingleClaimedJob(params: {
    deployment: Deployment;
    leaseToken: string;
  }): Promise<RunWorkerCycleResult> {
    const { deployment, leaseToken } = params;
    const abortController = new AbortController();
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let heartbeatInFlight = false;

    const startHeartbeat = () => {
      heartbeatTimer = setInterval(() => {
        if (heartbeatInFlight || abortController.signal.aborted) {
          return;
        }
        heartbeatInFlight = true;
        void workerRepository
          .renewLeaseSafely({
            deploymentId: deployment.id,
            workerId,
            leaseToken,
            leaseDurationMs,
          })
          .then((renewal) => {
            if (!renewal.renewed || renewal.cancelRequested) {
              logger.warn(
                {
                  workerId,
                  deploymentId: deployment.id,
                  projectId: deployment.projectId,
                  renewed: renewal.renewed,
                  reason: renewal.reason,
                  cancelRequested: renewal.cancelRequested,
                },
                renewal.cancelRequested
                  ? 'Aborting active worker execution due to cancellation request'
                  : 'Aborting active worker execution after losing deployment lease',
              );
              abortController.abort();
            }
          })
          .catch(() => {
            // Transient DB heartbeat hiccup leaves existing lease until expiry; next tick retries
          })
          .finally(() => {
            heartbeatInFlight = false;
          });
      }, heartbeatIntervalMs);
    };

    try {
      // Resolve immutable encrypted environment snapshot cleanly outside executor long-running step
      let envVars: ResolvedDeploymentEnvironmentVariable[];
      try {
        envVars = await variableResolver(deployment.projectId, deployment.id);
      } catch {
        const failRes = await workerRepository.completeWithLeaseSafely({
          deploymentId: deployment.id,
          workerId,
          leaseToken,
          result: {
            outcome: 'FAILED',
            failureCode: 'ENV_SNAPSHOT_RESOLUTION_FAILED',
            failureMessage:
              'Failed to decrypt immutable deployment environment-variable snapshot',
            retryable: false,
          },
        });
        if (!failRes.applied) {
          logger.warn(
            { workerId, deploymentId: deployment.id, reason: failRes.reason },
            'Discarded worker snapshot failure update because lease is no longer valid',
          );
        }
        return { processed: true, deploymentId: deployment.id };
      }

      const runningTransition = await workerRepository.markRunningSafely({
        deploymentId: deployment.id,
        workerId,
        leaseToken,
        leaseDurationMs,
      });

      if (!runningTransition.ok) {
        if (runningTransition.reason === 'CANCEL_REQUESTED') {
          await workerRepository.completeWithLeaseSafely({
            deploymentId: deployment.id,
            workerId,
            leaseToken,
            result: { outcome: 'CANCELLED' },
          });
        } else {
          logger.warn(
            {
              workerId,
              deploymentId: deployment.id,
              reason: runningTransition.reason,
            },
            'Worker aborted transition to RUNNING because deployment lease was lost or changed',
          );
        }
        return { processed: true, deploymentId: deployment.id };
      }

      startHeartbeat();

      let executionResult: DeploymentExecutionResult;
      const artifactReservation: DeploymentArtifactReservationCapability | undefined =
        artifactStorageProvider && artifactStorageConfig
          ? {
              async reserveArtifactUpload(input) {
                const artifactId = crypto.randomUUID();
                const objectKey = buildArtifactObjectKey({
                  projectId: runningTransition.deployment.projectId,
                  deploymentId: runningTransition.deployment.id,
                  attemptCount: runningTransition.deployment.attemptCount,
                  artifactId,
                });
                const res = await deploymentArtifactRepository.reserveUploadWithLeaseSafely({
                  artifactId,
                  projectId: runningTransition.deployment.projectId,
                  deploymentId: runningTransition.deployment.id,
                  attemptCount: runningTransition.deployment.attemptCount,
                  workerId,
                  leaseToken,
                  storageProvider: artifactStorageProvider.providerName,
                  objectKey,
                  sha256Digest: input.sha256Digest,
                  manifestSha256: input.manifestSha256,
                  totalBytes: input.totalBytes,
                  uncompressedBytes: input.uncompressedBytes,
                  fileCount: input.fileCount,
                  outputDirectory: input.outputDirectory,
                });
                if (!res.reserved) {
                  return { ok: false, reason: res.reason };
                }
                return {
                  ok: true,
                  target: {
                    artifactId,
                    storageProvider: artifactStorageProvider.providerName,
                    objectKey,
                    retentionDays: artifactStorageConfig.retentionDays,
                  },
                };
              },
              async markArtifactUploadFailed(input) {
                await deploymentArtifactRepository.markUploadFailedSafely({
                  artifactId: input.artifactId,
                  deploymentId: runningTransition.deployment.id,
                  projectId: runningTransition.deployment.projectId,
                  attemptCount: runningTransition.deployment.attemptCount,
                  failureCode: input.failureCode,
                  failureMessage: input.failureMessage,
                  cleanupGraceMs: artifactStorageConfig.cleanupGraceMs,
                });
              },
            }
          : undefined;

      try {
        const context = buildExecutionContext({
          deployment: runningTransition.deployment,
          workerId,
          environmentVariables: envVars,
          abortSignal: abortController.signal,
          ...(artifactReservation ? { artifactReservation } : {}),
        });
        executionResult = await executor.execute(context);
      } catch (execError) {
        if (abortController.signal.aborted) {
          executionResult = {
            outcome: 'CANCELLED',
            reason: 'Execution aborted following cancellation or shutdown signal',
          };
        } else {
          executionResult = {
            outcome: 'FAILED',
            failureCode: 'DEPLOYMENT_EXECUTOR_ERROR',
            failureMessage:
              execError instanceof Error ? execError.message : 'Deployment executor failed',
            retryable: false,
          };
        }
      } finally {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
      }

      const uploadedArtifactForCleanup =
        executionResult.outcome === 'SUCCEEDED' ? executionResult.artifact ?? null : null;

      let completion: Awaited<ReturnType<DeploymentWorkerRepository['completeWithLeaseSafely']>>;
      try {
        completion = await workerRepository.completeWithLeaseSafely({
          deploymentId: deployment.id,
          workerId,
          leaseToken,
          result: executionResult,
        });
      } catch (err) {
        if (uploadedArtifactForCleanup) {
          await deploymentArtifactRepository
            .markUploadFailedSafely({
              artifactId: uploadedArtifactForCleanup.artifactId,
              deploymentId: deployment.id,
              projectId: deployment.projectId,
              attemptCount: uploadedArtifactForCleanup.attemptCount,
              failureCode: 'ARTIFACT_PUBLICATION_FAILED',
              failureMessage: 'Database completion failed after artifact upload',
              ...(artifactStorageConfig ? { cleanupGraceMs: artifactStorageConfig.cleanupGraceMs } : {}),
            })
            .catch(() => undefined);
          await artifactStorageProvider
            ?.deleteObject({ objectKey: uploadedArtifactForCleanup.objectKey })
            .catch(() => undefined);
        }
        throw err;
      }

      if (!completion.applied) {
        if (uploadedArtifactForCleanup) {
          await deploymentArtifactRepository
            .markUploadFailedSafely({
              artifactId: uploadedArtifactForCleanup.artifactId,
              deploymentId: deployment.id,
              projectId: deployment.projectId,
              attemptCount: uploadedArtifactForCleanup.attemptCount,
              failureCode: 'ARTIFACT_LEASE_LOST',
              failureMessage: 'Deployment lease expired or was cancelled before artifact publication',
              ...(artifactStorageConfig ? { cleanupGraceMs: artifactStorageConfig.cleanupGraceMs } : {}),
            })
            .catch(() => undefined);
          await artifactStorageProvider
            ?.deleteObject({ objectKey: uploadedArtifactForCleanup.objectKey })
            .catch(() => undefined);
        }
        logger.warn(
          {
            workerId,
            deploymentId: deployment.id,
            projectId: deployment.projectId,
            reason: completion.reason,
          },
          'Worker discarded completion update because deployment lease was lost or expired',
        );
      } else {
        logger.info(
          {
            workerId,
            deploymentId: deployment.id,
            projectId: deployment.projectId,
            status: completion.deployment.status,
            attemptCount: completion.deployment.attemptCount,
          },
          'Worker persisted final deployment outcome',
        );
      }

      return { processed: true, deploymentId: deployment.id };
    } finally {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
    }
  }

  async function runSingleCycle(): Promise<RunWorkerCycleResult> {
    if (stopRequested) {
      return { processed: false, deploymentId: null };
    }

    const reclaimed = await workerRepository.reclaimExpiredLeasesSafely({
      projectId: options.projectId,
      limit: 20,
    });
    if (reclaimed.length > 0) {
      logger.warn(
        {
          workerId,
          reclaimedCount: reclaimed.length,
          deployments: reclaimed.map((r) => ({
            deploymentId: r.deploymentId,
            nextStatus: r.nextStatus,
          })),
        },
        'Recovered expired deployment worker leases',
      );
    }

    if (orphanReconciler) {
      try {
        const reaped = await orphanReconciler();
        if (reaped > 0) {
          logger.warn(
            { workerId, reapedCount: reaped },
            'Reaped orphaned sandbox build containers with expired or terminal leases',
          );
        }
      } catch {
        // Non-fatal: container reconciliation retries on subsequent sweep cycles
      }
    }

    if (artifactReconciler) {
      try {
        const cleaned = await artifactReconciler();
        if (cleaned > 0) {
          logger.info(
            { workerId, cleanedArtifactCount: cleaned },
            'Reconciled orphaned or expired deployment build artifacts',
          );
        }
      } catch {
        // Non-fatal: artifact reconciliation retries on subsequent sweep cycles
      }
    }

    if (stopRequested) {
      return { processed: false, deploymentId: null };
    }

    const claimed = await workerRepository.claimNextDeploymentSafely({
      workerId,
      leaseDurationMs,
      projectId: options.projectId,
    });
    if (!claimed) {
      return { processed: false, deploymentId: null };
    }

    logger.info(
      {
        workerId,
        deploymentId: claimed.deployment.id,
        projectId: claimed.deployment.projectId,
        attemptCount: claimed.deployment.attemptCount,
      },
      'Worker claimed queued deployment',
    );

    return executeSingleClaimedJob(claimed);
  }

  function runLoop(): Promise<void> {
    return (async () => {
      while (!stopRequested) {
        try {
          inFlightExecutionPromise = runSingleCycle();
          const result = await inFlightExecutionPromise;
          inFlightExecutionPromise = null;

          if (result.processed && !stopRequested) {
            // Immediately check for another queued deployment before waiting
            continue;
          }
        } catch (err) {
          inFlightExecutionPromise = null;
          logger.error(
            { workerId, err: err instanceof Error ? err.message : 'Unknown error' },
            'Unexpected error during deployment worker cycle',
          );
        }

        await waitForNextCycle();
      }
    })();
  }

  let redisMessageHandler: ((channel: string, message: string) => void) | null = null;

  return {
    workerId,
    leaseDurationMs,
    heartbeatIntervalMs,
    pollIntervalMs,

    isRunning(): boolean {
      return running;
    },

    notifyWakeup(): void {
      triggerWakeup();
    },

    start(): void {
      if (running) {
        return;
      }
      running = true;
      stopRequested = false;

      if (options.redisSubscriber && options.redisSubscriber.status !== 'end') {
        redisMessageHandler = (channel: string) => {
          if (channel === DEPLOYMENT_WAKEUP_CHANNEL) {
            triggerWakeup();
          }
        };
        options.redisSubscriber.on('message', redisMessageHandler);
        void options.redisSubscriber.subscribe(DEPLOYMENT_WAKEUP_CHANNEL).catch(() => {
          // Polling remains authoritative
        });
      }

      activeLoopPromise = runLoop();
    },

    async stop(): Promise<void> {
      if (!running && !activeLoopPromise && !inFlightExecutionPromise) {
        return;
      }
      stopRequested = true;
      triggerWakeup();

      // Wait cleanly for any currently executing job to finish and persist its outcome
      // without falsely signalling user cancellation via AbortController.
      if (inFlightExecutionPromise) {
        await inFlightExecutionPromise.catch(() => undefined);
      }

      if (activeLoopPromise) {
        await activeLoopPromise.catch(() => undefined);
        activeLoopPromise = null;
      }

      if (options.redisSubscriber && redisMessageHandler) {
        options.redisSubscriber.off('message', redisMessageHandler);
        redisMessageHandler = null;
        if (options.redisSubscriber.status === 'ready') {
          await options.redisSubscriber.unsubscribe(DEPLOYMENT_WAKEUP_CHANNEL).catch(() => undefined);
        }
      }

      running = false;
    },

    async runOnce(): Promise<RunWorkerCycleResult> {
      if (inFlightExecutionPromise) {
        return inFlightExecutionPromise;
      }
      inFlightExecutionPromise = runSingleCycle();
      try {
        return await inFlightExecutionPromise;
      } finally {
        inFlightExecutionPromise = null;
      }
    },
  };
}

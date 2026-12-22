import {
  type DeploymentBuildOutputSummary,
  RESERVED_ENVIRONMENT_VARIABLE_NAMES,
} from '@shipit/shared';
import type { ArtifactStorageConfig, ArtifactStorageEnv } from '../config/artifactStorage.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import {
  type BuildSandboxConfig,
  type BuildSandboxEnv,
  isValidPinnedDockerImage,
} from '../config/sandbox.js';
import { redactGitHubSecrets } from '../integrations/github/github.errors.js';
import {
  createGitHubSourceArchiveService,
  type GitHubSourceArchiveProvider,
  SourceArchiveAcquisitionError,
} from '../integrations/github/github.source-archive.js';
import {
  deploymentWorkerRepository,
  type FenceContainerDeploymentParams,
  type FenceContainerRemovalDecision,
} from '../repositories/deploymentWorker.repository.js';
import {
  type ArtifactStorageProvider,
  ArtifactStorageError,
  resolveConfiguredArtifactStorage,
} from '../services/artifactStorage.js';
import type {
  DeploymentExecutionContext,
  DeploymentExecutionResult,
  DeploymentExecutor,
} from './deploymentExecutor.js';
import {
  DockerEngineError,
  type DockerContainerCreateSpec,
  type DockerSandboxClient,
  HttpDockerSandboxClient,
} from './dockerClient.js';
import {
  ArchiveSecurityError,
  inspectAndPackSandboxOutputArtifact,
  inspectSandboxOutputTar,
  sanitizeGitHubSourceTarball,
} from './sourceArchive.js';

const RESERVED_ENV_SET = new Set<string>(RESERVED_ENVIRONMENT_VARIABLE_NAMES);
const BLOCKED_ENV_PREFIXES = [
  'DOCKER_',
  'GITHUB_APP_',
  'ENV_VAR_ENCRYPTION_',
  'DATABASE_',
  'REDIS_',
  'JWT_',
  'AWS_',
];
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const VALID_RELATIVE_PATH_CHAR_PATTERN = /^[A-Za-z0-9._/@-]+$/;

function validateSandboxRelativePath(rawPath: string, allowDotRoot: boolean): string | null {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes('//')) {
    return null;
  }
  if (!VALID_RELATIVE_PATH_CHAR_PATTERN.test(trimmed)) {
    return null;
  }
  if (trimmed === '.') {
    return allowDotRoot ? '.' : null;
  }
  const normalized = trimmed.replace(/\/+$/, '');
  if (normalized.length === 0) {
    return null;
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      return null;
    }
  }
  return normalized;
}

export function isAllowedSandboxEnvironmentKey(key: string): boolean {
  if (RESERVED_ENV_SET.has(key)) {
    return false;
  }
  for (const prefix of BLOCKED_ENV_PREFIXES) {
    if (key.startsWith(prefix)) {
      return false;
    }
  }
  return /^[A-Z][A-Z0-9_]{0,127}$/.test(key);
}

/**
 * Redacts known decrypted secret values and GitHub credential tokens from sandbox logs
 * before persistence or API visibility, enforcing a strict output byte cap.
 */
export function sanitizeAndBoundBuildLogs(
  rawLogs: string,
  secretValues: ReadonlyArray<string>,
  maxLogBytes: number,
  alreadyTruncated = false,
): { logs: string; truncated: boolean } {
  let cleaned = redactGitHubSecrets(rawLogs);
  // Replace longer secret strings first to minimize partial-match artifacts
  const orderedSecrets = [...new Set(secretValues)]
    .filter((s) => s.length >= 3)
    .sort((a, b) => b.length - a.length);

  for (const secret of orderedSecrets) {
    if (cleaned.includes(secret)) {
      cleaned = cleaned.split(secret).join('[REDACTED]');
    }
  }

  const byteLen = Buffer.byteLength(cleaned, 'utf8');
  if (byteLen <= maxLogBytes) {
    return { logs: cleaned, truncated: alreadyTruncated };
  }

  const slice = Buffer.from(cleaned, 'utf8').subarray(0, maxLogBytes).toString('utf8');
  return { logs: slice, truncated: true };
}

export interface CreateSandboxedDeploymentExecutorDeps {
  readonly sandboxEnv: BuildSandboxEnv;
  readonly dockerClient?: DockerSandboxClient;
  readonly sourceArchiveProvider?: GitHubSourceArchiveProvider;
  readonly artifactStorageEnv?: ArtifactStorageEnv;
  readonly artifactStorageProvider?: ArtifactStorageProvider | null;
  readonly artifactStorageConfig?: ArtifactStorageConfig | null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function reconcileOrphanedSandboxContainers(params: {
  readonly dockerClient: DockerSandboxClient;
  readonly fenceDeploymentContainer?: (
    params: FenceContainerDeploymentParams,
  ) => Promise<FenceContainerRemovalDecision>;
  readonly deploymentLookup?: (
    deploymentIds: ReadonlyArray<string>,
  ) => Promise<ReadonlyArray<{ id: string; status: string }>>;
}): Promise<number> {
  const managed = await params.dockerClient.listManagedContainers();
  if (managed.length === 0) {
    return 0;
  }

  const shipitContainers = managed.filter((c) => c.managed);
  if (shipitContainers.length === 0) {
    return 0;
  }

  const validDeploymentIds = [
    ...new Set(
      shipitContainers
        .map((c) => c.deploymentId)
        .filter((id): id is string => id !== null && UUID_PATTERN.test(id)),
    ),
  ];

  // When a custom legacy lookup is supplied, keep supporting it; in production,
  // every valid container is atomically revalidated and lease-fenced under a
  // short row lock immediately before Docker removal (never holding DB locks across HTTP).
  const legacyActiveSet =
    params.deploymentLookup && validDeploymentIds.length > 0
      ? new Set((await params.deploymentLookup(validDeploymentIds)).map((row) => row.id))
      : null;

  const fenceFn =
    params.fenceDeploymentContainer ??
    ((fenceParams: FenceContainerDeploymentParams) =>
      deploymentWorkerRepository.fenceContainerDeploymentForRemovalSafely(fenceParams));

  let removed = 0;

  for (const container of shipitContainers) {
    let shouldRemove = false;

    if (!container.deploymentId || !UUID_PATTERN.test(container.deploymentId)) {
      // ShipIt-managed container with malformed or missing deployment UUID cannot belong to an active lease.
      shouldRemove = true;
    } else if (legacyActiveSet !== null) {
      shouldRemove = !legacyActiveSet.has(container.deploymentId);
    } else {
      const decision = await fenceFn({
        deploymentId: container.deploymentId,
        expectedAttemptCount: container.attemptCount,
        expectedWorkerId: container.workerId,
      });
      shouldRemove = decision.removable;
    }

    if (shouldRemove) {
      try {
        await params.dockerClient.removeContainer(container.id, true);
        removed += 1;
      } catch {
        // Bounded best-effort: next reconciliation sweep will retry
      }
    }
  }

  return removed;
}

export function createSandboxedDeploymentExecutor(
  deps: CreateSandboxedDeploymentExecutorDeps,
): DeploymentExecutor {
  if (!deps.sandboxEnv.enabled || !deps.sandboxEnv.config) {
    return {
      execute(): Promise<DeploymentExecutionResult> {
        return Promise.resolve({
          outcome: 'FAILED',
          failureCode: 'BUILD_SANDBOX_NOT_IMPLEMENTED',
          failureMessage:
            'Isolated build execution sandbox is disabled in environment configuration',
          retryable: false,
        });
      },
    };
  }

  const config: BuildSandboxConfig = deps.sandboxEnv.config;
  const dockerClient =
    deps.dockerClient ??
    new HttpDockerSandboxClient({
      dockerHost: config.dockerHost,
      tlsVerify: config.dockerTlsVerify,
      certPath: config.dockerCertPath,
    });
  const sourceArchiveProvider = deps.sourceArchiveProvider ?? createGitHubSourceArchiveService();
  const configuredArtifactStorage = resolveConfiguredArtifactStorage(
    deps.artifactStorageEnv ?? env.artifactStorage,
  );
  const artifactStorageProvider =
    deps.artifactStorageProvider !== undefined
      ? deps.artifactStorageProvider
      : (configuredArtifactStorage?.provider ?? null);
  const artifactStorageConfig =
    deps.artifactStorageConfig !== undefined
      ? deps.artifactStorageConfig
      : (configuredArtifactStorage?.config ?? null);

  return {
    async execute(context: DeploymentExecutionContext): Promise<DeploymentExecutionResult> {
      const startedAtMs = Date.now();
      const secretValues = context.environmentVariables
        .filter((v) => v.isSecret)
        .map((v) => v.value);

      if (!isValidPinnedDockerImage(config.image)) {
        return {
          outcome: 'FAILED',
          failureCode: 'BUILD_SANDBOX_CONFIGURATION_INVALID',
          failureMessage: 'Sandbox build image must specify an explicit pinned tag or digest',
          retryable: false,
        };
      }

      const overrides = context.config.environmentConfigOverrides;
      const effectiveInstallCommand =
        overrides.installCommand !== undefined
          ? overrides.installCommand
          : context.config.installCommand;
      const effectiveBuildCommand =
        overrides.buildCommand !== undefined ? overrides.buildCommand : context.config.buildCommand;
      const effectiveRootDirRaw =
        overrides.rootDirectory !== undefined
          ? overrides.rootDirectory
          : context.config.rootDirectory;
      const effectiveOutputDirRaw =
        overrides.outputDirectory !== undefined
          ? overrides.outputDirectory
          : context.config.outputDirectory;

      if (context.config.runtime === 'DOCKER' || context.config.framework === 'DOCKER') {
        return {
          outcome: 'FAILED',
          failureCode: 'BUILD_CONFIGURATION_UNSUPPORTED',
          failureMessage:
            'Dockerfile runtime builds are not supported inside the unprivileged isolated build sandbox',
          retryable: false,
        };
      }

      const normalizedRootDir = validateSandboxRelativePath(effectiveRootDirRaw, true);
      if (!normalizedRootDir) {
        return {
          outcome: 'FAILED',
          failureCode: 'BUILD_OUTPUT_INVALID',
          failureMessage: 'Configured deployment root directory is invalid',
          retryable: false,
        };
      }

      let normalizedOutputDir: string | null = null;
      if (effectiveOutputDirRaw !== null) {
        normalizedOutputDir = validateSandboxRelativePath(effectiveOutputDirRaw, false);
        if (!normalizedOutputDir) {
          return {
            outcome: 'FAILED',
            failureCode: 'BUILD_OUTPUT_INVALID',
            failureMessage: 'Configured deployment output directory is invalid',
            retryable: false,
          };
        }
      }

      const commandsToRun: string[] = [];
      for (const cmd of [effectiveInstallCommand, effectiveBuildCommand]) {
        if (cmd === null) {
          continue;
        }
        if (CONTROL_CHAR_PATTERN.test(cmd) || cmd.trim().length === 0) {
          return {
            outcome: 'FAILED',
            failureCode: 'BUILD_CONFIGURATION_UNSUPPORTED',
            failureMessage: 'Deployment build command contains disallowed control characters',
            retryable: false,
          };
        }
        commandsToRun.push(cmd.trim());
      }

      const isStaticBuild =
        context.config.runtime === 'STATIC' || context.config.framework === 'STATIC';
      if (commandsToRun.length === 0 && !isStaticBuild) {
        return {
          outcome: 'FAILED',
          failureCode: 'BUILD_CONFIGURATION_UNSUPPORTED',
          failureMessage:
            'Deployment configuration must specify a build or install command unless using STATIC runtime',
          retryable: false,
        };
      }

      if (context.abortSignal.aborted) {
        return {
          outcome: 'CANCELLED',
          reason: 'Deployment cancelled before sandbox start',
        };
      }

      // 1. Validate Docker Engine availability & pinned build image before downloading source
      try {
        await dockerClient.ping({ abortSignal: context.abortSignal });
        await dockerClient.ensureImageAvailable(config.image, { abortSignal: context.abortSignal });
      } catch (err) {
        if (context.abortSignal.aborted) {
          return {
            outcome: 'CANCELLED',
            reason: 'Deployment cancelled during sandbox availability check',
          };
        }
        if (err instanceof DockerEngineError && err.code === 'DOCKER_IMAGE_MISSING') {
          return {
            outcome: 'FAILED',
            failureCode: 'BUILD_SANDBOX_START_FAILED',
            failureMessage: err.message,
            retryable: false,
          };
        }
        return {
          outcome: 'FAILED',
          failureCode: 'BUILD_SANDBOX_UNAVAILABLE',
          failureMessage: 'Docker build sandbox daemon is unavailable',
          retryable: true,
        };
      }

      // 2. Acquire verified immutable commit tarball and sanitize strictly in memory (no host extract)
      let sanitizedArchive;
      try {
        const acquired = await sourceArchiveProvider.acquireCommitArchive({
          projectId: context.projectId,
          githubInstallationId: context.source.githubInstallationId,
          githubRepositoryId: context.source.githubRepositoryId,
          expectedRepositoryFullName: context.source.repositoryFullName,
          commitSha: context.source.commitSha,
          maxArchiveBytes: config.maxSourceArchiveBytes,
          abortSignal: context.abortSignal,
        });

        sanitizedArchive = await sanitizeGitHubSourceTarball(acquired.archiveBuffer, {
          maxArchiveBytes: config.maxSourceArchiveBytes,
          maxExtractedBytes: config.maxExtractedBytes,
          maxFiles: config.maxSourceFiles,
          uid: config.uid,
          gid: config.gid,
        });
      } catch (err) {
        if (context.abortSignal.aborted) {
          return {
            outcome: 'CANCELLED',
            reason: 'Deployment cancelled during source acquisition',
          };
        }
        if (err instanceof ArchiveSecurityError) {
          return {
            outcome: 'FAILED',
            failureCode: err.code,
            failureMessage: err.message,
            retryable: false,
          };
        }
        if (err instanceof SourceArchiveAcquisitionError) {
          return {
            outcome: 'FAILED',
            failureCode: err.code,
            failureMessage: err.message,
            retryable: false,
          };
        }
        return {
          outcome: 'FAILED',
          failureCode: 'BUILD_SOURCE_DOWNLOAD_FAILED',
          failureMessage: 'Failed to acquire and validate repository source archive',
          retryable: true,
        };
      }

      // 3. Construct isolated container environment allowlist (zero host env, zero tokens/infra creds)
      const containerEnv: string[] = [
        'HOME=/tmp',
        'TMPDIR=/tmp',
        'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        'CI=true',
        `NODE_ENV=${context.environment.type === 'DEVELOPMENT' ? 'development' : 'production'}`,
      ];
      for (const envVar of context.environmentVariables) {
        if (isAllowedSandboxEnvironmentKey(envVar.key) && !CONTROL_CHAR_PATTERN.test(envVar.value)) {
          containerEnv.push(`${envVar.key}=${envVar.value}`);
        }
      }

      const workingDir =
        normalizedRootDir === '.' ? '/workspace' : `/workspace/${normalizedRootDir}`;

      const createSpec: DockerContainerCreateSpec = {
        Image: config.image,
        User: `${config.uid}:${config.gid}`,
        Env: containerEnv,
        WorkingDir: '/workspace',
        Entrypoint: [],
        Cmd: ['sleep', String(Math.ceil(config.timeoutMs / 1000) + 60)],
        NetworkDisabled: true,
        Labels: {
          'shipit.managed': 'true',
          'shipit.deployment_id': context.deploymentId,
          'shipit.project_id': context.projectId,
          'shipit.worker_id': context.workerId,
          'shipit.attempt_count': String(context.attemptCount),
        },
        HostConfig: {
          Privileged: false,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges:true'],
          ReadonlyRootfs: true,
          NetworkMode: 'none',
          PidMode: '',
          IpcMode: '',
          Devices: [],
          Binds: [],
          Mounts: [
            {
              Type: 'volume',
              Target: '/workspace',
              ReadOnly: false,
              VolumeOptions: {
                DriverConfig: {
                  Name: 'local',
                  Options: {
                    type: 'tmpfs',
                    device: 'tmpfs',
                    o: `size=${config.workspaceSizeMb}m,nosuid,nodev,uid=${config.uid},gid=${config.gid},mode=0755`,
                  },
                },
              },
            },
          ],
          Tmpfs: {
            '/tmp': `rw,noexec,nosuid,nodev,size=${config.tmpSizeMb}m,uid=${config.uid},gid=${config.gid},mode=1777`,
          },
          NanoCpus: Math.round(config.cpuCores * 1_000_000_000),
          Memory: config.memoryMb * 1024 * 1024,
          MemorySwap: config.memoryMb * 1024 * 1024,
          PidsLimit: config.pidsLimit,
          AutoRemove: false,
        },
      };

      let containerId: string | null = null;
      let combinedRawLogs = '';
      let rawLogsTruncated = false;
      let timedOut = false;
      let readingOutputArchive = false;

      const execAbortController = new AbortController();
      const timeoutHandle = setTimeout(() => {
        timedOut = true;
        execAbortController.abort();
        if (containerId) {
          void dockerClient.killContainer(containerId, 'SIGKILL').catch(() => undefined);
        }
      }, config.timeoutMs);

      const onParentAbort = () => {
        execAbortController.abort();
        if (containerId) {
          void dockerClient.killContainer(containerId, 'SIGKILL').catch(() => undefined);
        }
      };
      context.abortSignal.addEventListener('abort', onParentAbort, { once: true });

      try {
        const created = await dockerClient.createContainer(createSpec, {
          abortSignal: execAbortController.signal,
        });
        containerId = created.id;

        if (context.abortSignal.aborted) {
          return { outcome: 'CANCELLED', reason: 'Deployment cancelled before container start' };
        }

        await dockerClient.startContainer(containerId, {
          abortSignal: execAbortController.signal,
        });
        await dockerClient.putArchive(containerId, '/workspace', sanitizedArchive.tarBuffer, {
          abortSignal: execAbortController.signal,
        });

        for (const cmd of commandsToRun) {
          const execRes = await dockerClient.execCommand(containerId, {
            cmd: ['/bin/sh', '-c', cmd],
            workingDir,
            env: containerEnv,
            maxLogBytes: Math.max(1024, config.maxLogBytes - Buffer.byteLength(combinedRawLogs, 'utf8')),
            abortSignal: execAbortController.signal,
          });

          combinedRawLogs += (combinedRawLogs.length > 0 && execRes.logs.length > 0 ? '\n' : '') + execRes.logs;
          if (execRes.truncated) {
            rawLogsTruncated = true;
          }

          if (context.abortSignal.aborted) {
            return {
              outcome: 'CANCELLED',
              reason: 'Deployment cancelled or lease lost during sandbox build execution',
            };
          }

          if (timedOut) {
            const bounded = sanitizeAndBoundBuildLogs(
              combinedRawLogs,
              secretValues,
              config.maxLogBytes,
              rawLogsTruncated,
            );
            return {
              outcome: 'FAILED',
              failureCode: 'BUILD_EXECUTION_TIMEOUT',
              failureMessage: `Build execution exceeded timeout (${config.timeoutMs}ms)`,
              retryable: false,
              buildLogs: bounded.logs,
              buildLogsTruncated: bounded.truncated,
              buildDurationMs: Date.now() - startedAtMs,
            };
          }

          if (execRes.exitCode !== 0) {
            const bounded = sanitizeAndBoundBuildLogs(
              combinedRawLogs,
              secretValues,
              config.maxLogBytes,
              rawLogsTruncated,
            );
            return {
              outcome: 'FAILED',
              failureCode: 'BUILD_EXECUTION_FAILED',
              failureMessage: `Sandbox build command exited with status ${execRes.exitCode}`,
              retryable: false,
              buildLogs: bounded.logs,
              buildLogsTruncated: bounded.truncated,
              buildDurationMs: Date.now() - startedAtMs,
            };
          }
        }

        const boundedLogs = sanitizeAndBoundBuildLogs(
          combinedRawLogs,
          secretValues,
          config.maxLogBytes,
          rawLogsTruncated,
        );

        let outputSummary: DeploymentBuildOutputSummary | null = null;
        let uploadedArtifact:
          | {
              readonly artifactId: string;
              readonly objectKey: string;
              readonly attemptCount: number;
              readonly retentionDays: number;
            }
          | null = null;

        if (normalizedOutputDir) {
          const outputPathInContainer =
            normalizedRootDir === '.'
              ? `/workspace/${normalizedOutputDir}`
              : `/workspace/${normalizedRootDir}/${normalizedOutputDir}`;

          readingOutputArchive = true;
          const rawOutputTar = await dockerClient.getArchive(
            containerId,
            outputPathInContainer,
            config.maxOutputBytes + 1024 * 1024,
            { abortSignal: execAbortController.signal },
          );
          readingOutputArchive = false;

          if (artifactStorageProvider && artifactStorageConfig) {
            // Stop the container build timeout before remote artifact transfer so
            // uploads use their own storage timeout and cooperative abortSignal.
            clearTimeout(timeoutHandle);

            const packed = await inspectAndPackSandboxOutputArtifact(rawOutputTar, {
              outputDirectory: normalizedOutputDir,
              maxOutputBytes: config.maxOutputBytes,
              maxOutputFiles: config.maxOutputFiles,
              maxArtifactBytes: artifactStorageConfig.maxArtifactBytes,
            });
            outputSummary = packed.summary;

            if (!context.artifactReservation) {
              return {
                outcome: 'FAILED',
                failureCode: 'ARTIFACT_UPLOAD_FAILED',
                failureMessage: 'Deployment worker lease reservation capability is unavailable',
                retryable: false,
                buildLogs: boundedLogs.logs,
                buildLogsTruncated: boundedLogs.truncated,
                buildDurationMs: Date.now() - startedAtMs,
              };
            }

            const reservation = await context.artifactReservation.reserveArtifactUpload({
              sha256Digest: packed.sha256Digest,
              manifestSha256: packed.summary.digestSha256,
              totalBytes: packed.artifactBytes,
              uncompressedBytes: packed.summary.totalBytes,
              fileCount: packed.summary.fileCount,
              outputDirectory: normalizedOutputDir,
            });

            if (!reservation.ok) {
              if (reservation.reason === 'CANCEL_REQUESTED' || context.abortSignal.aborted) {
                return {
                  outcome: 'CANCELLED',
                  reason: 'Deployment cancelled before build artifact upload started',
                };
              }
              return {
                outcome: 'FAILED',
                failureCode: 'ARTIFACT_LEASE_INVALID',
                failureMessage: 'Deployment lease expired or was lost prior to artifact upload',
                retryable: false,
                buildLogs: boundedLogs.logs,
                buildLogsTruncated: boundedLogs.truncated,
                buildDurationMs: Date.now() - startedAtMs,
              };
            }

            const target = reservation.target;
            try {
              const stored = await artifactStorageProvider.putObject({
                objectKey: target.objectKey,
                body: packed.tarGzBuffer,
                expectedBytes: packed.artifactBytes,
                expectedSha256: packed.sha256Digest,
                maxBytes: artifactStorageConfig.maxArtifactBytes,
                contentType: 'application/gzip',
                abortSignal: context.abortSignal,
              });

              const verifiedHead = await artifactStorageProvider.headObject({
                objectKey: target.objectKey,
                abortSignal: context.abortSignal,
              });

              if (
                !verifiedHead ||
                verifiedHead.contentLength !== packed.artifactBytes ||
                stored.bytesStored !== packed.artifactBytes ||
                stored.sha256Digest !== packed.sha256Digest
              ) {
                throw new ArtifactStorageError(
                  'ARTIFACT_INTEGRITY_MISMATCH',
                  'Stored artifact verification failed size or digest comparison',
                );
              }

              if (context.abortSignal.aborted) {
                await artifactStorageProvider
                  .deleteObject({ objectKey: target.objectKey })
                  .catch(() => undefined);
                await context.artifactReservation.markArtifactUploadFailed({
                  artifactId: target.artifactId,
                  failureCode: 'ARTIFACT_UPLOAD_CANCELLED',
                  failureMessage: 'Deployment cancelled or lost lease during artifact upload',
                });
                return {
                  outcome: 'CANCELLED',
                  reason: 'Deployment cancelled or lease lost during artifact upload',
                };
              }

              uploadedArtifact = {
                artifactId: target.artifactId,
                objectKey: target.objectKey,
                attemptCount: context.attemptCount,
                retentionDays: target.retentionDays,
              };
            } catch (uploadErr) {
              await artifactStorageProvider
                .deleteObject({ objectKey: target.objectKey })
                .catch(() => undefined);
              const errCode =
                uploadErr instanceof ArtifactStorageError
                  ? uploadErr.code
                  : 'ARTIFACT_UPLOAD_FAILED';
              const errMessage =
                uploadErr instanceof ArtifactStorageError
                  ? uploadErr.message
                  : 'Failed uploading validated build artifact to storage';
              await context.artifactReservation
                .markArtifactUploadFailed({
                  artifactId: target.artifactId,
                  failureCode: errCode,
                  failureMessage: errMessage,
                })
                .catch(() => undefined);

              if (context.abortSignal.aborted) {
                return {
                  outcome: 'CANCELLED',
                  reason: 'Deployment cancelled or lease lost during artifact upload',
                };
              }

              return {
                outcome: 'FAILED',
                failureCode:
                  errCode === 'ARTIFACT_SIZE_LIMIT_EXCEEDED'
                    ? 'BUILD_OUTPUT_LIMIT_EXCEEDED'
                    : errCode,
                failureMessage: errMessage,
                retryable:
                  uploadErr instanceof ArtifactStorageError ? uploadErr.retryable : false,
                buildLogs: boundedLogs.logs,
                buildLogsTruncated: boundedLogs.truncated,
                buildDurationMs: Date.now() - startedAtMs,
              };
            }
          } else {
            outputSummary = inspectSandboxOutputTar(rawOutputTar, {
              outputDirectory: normalizedOutputDir,
              maxOutputBytes: config.maxOutputBytes,
              maxOutputFiles: config.maxOutputFiles,
            });
          }
        }

        if (context.abortSignal.aborted) {
          if (uploadedArtifact && artifactStorageProvider) {
            await artifactStorageProvider
              .deleteObject({ objectKey: uploadedArtifact.objectKey })
              .catch(() => undefined);
            await context.artifactReservation
              ?.markArtifactUploadFailed({
                artifactId: uploadedArtifact.artifactId,
                failureCode: 'ARTIFACT_UPLOAD_CANCELLED',
                failureMessage: 'Deployment cancelled prior to artifact publication',
              })
              .catch(() => undefined);
          }
          return {
            outcome: 'CANCELLED',
            reason: 'Deployment cancelled prior to publishing sandbox build result',
          };
        }

        return {
          outcome: 'SUCCEEDED',
          summary: outputSummary
            ? `Isolated build completed (${outputSummary.fileCount} output files, ${outputSummary.totalBytes} bytes)`
            : 'Isolated build completed cleanly',
          buildLogs: boundedLogs.logs,
          buildLogsTruncated: boundedLogs.truncated,
          buildDurationMs: Date.now() - startedAtMs,
          outputSummary,
          ...(uploadedArtifact ? { artifact: uploadedArtifact } : {}),
        };
      } catch (err) {
        if (context.abortSignal.aborted) {
          return {
            outcome: 'CANCELLED',
            reason: 'Deployment cancelled during sandbox build execution',
          };
        }
        if (timedOut) {
          const bounded = sanitizeAndBoundBuildLogs(
            combinedRawLogs,
            secretValues,
            config.maxLogBytes,
            rawLogsTruncated,
          );
          return {
            outcome: 'FAILED',
            failureCode: 'BUILD_EXECUTION_TIMEOUT',
            failureMessage: `Build execution exceeded timeout (${config.timeoutMs}ms)`,
            retryable: false,
            buildLogs: bounded.logs,
            buildLogsTruncated: bounded.truncated,
            buildDurationMs: Date.now() - startedAtMs,
          };
        }

        const bounded = sanitizeAndBoundBuildLogs(
          combinedRawLogs,
          secretValues,
          config.maxLogBytes,
          rawLogsTruncated,
        );

        if (err instanceof ArchiveSecurityError) {
          return {
            outcome: 'FAILED',
            failureCode: err.code,
            failureMessage: err.message,
            retryable: false,
            buildLogs: bounded.logs,
            buildLogsTruncated: bounded.truncated,
            buildDurationMs: Date.now() - startedAtMs,
          };
        }

        if (err instanceof DockerEngineError) {
          const failureCode =
            err.code === 'DOCKER_TIMEOUT'
              ? 'BUILD_EXECUTION_TIMEOUT'
              : err.code === 'DOCKER_UNAVAILABLE'
                ? 'BUILD_SANDBOX_UNAVAILABLE'
                : err.statusCode === 413
                  ? 'BUILD_OUTPUT_LIMIT_EXCEEDED'
                  : readingOutputArchive && err.statusCode === 404
                    ? 'BUILD_OUTPUT_INVALID'
                    : 'BUILD_SANDBOX_START_FAILED';
          return {
            outcome: 'FAILED',
            failureCode,
            failureMessage:
              failureCode === 'BUILD_OUTPUT_INVALID'
                ? 'Configured build output directory was not produced by the build'
                : err.message,
            retryable: err.code === 'DOCKER_UNAVAILABLE',
            buildLogs: bounded.logs,
            buildLogsTruncated: bounded.truncated,
            buildDurationMs: Date.now() - startedAtMs,
          };
        }

        logger.warn(
          {
            deploymentId: context.deploymentId,
            projectId: context.projectId,
            workerId: context.workerId,
          },
          'Sandbox build execution failed unexpectedly',
        );
        return {
          outcome: 'FAILED',
          failureCode: 'BUILD_EXECUTION_FAILED',
          failureMessage: 'Isolated sandbox execution failed',
          retryable: false,
          buildLogs: bounded.logs,
          buildLogsTruncated: bounded.truncated,
          buildDurationMs: Date.now() - startedAtMs,
        };
      } finally {
        clearTimeout(timeoutHandle);
        context.abortSignal.removeEventListener('abort', onParentAbort);
        if (containerId) {
          try {
            await dockerClient.killContainer(containerId, 'SIGKILL');
          } catch {
            logger.warn(
              {
                deploymentId: context.deploymentId,
                projectId: context.projectId,
                workerId: context.workerId,
              },
              'Failed stopping sandbox container during cleanup; removal and orphan sweep will recover',
            );
          }
          try {
            await dockerClient.removeContainer(containerId, true);
          } catch {
            logger.warn(
              {
                deploymentId: context.deploymentId,
                projectId: context.projectId,
                workerId: context.workerId,
              },
              'Failed removing sandbox container during cleanup; orphan reconciliation will retry',
            );
          }
        }
      }
    },
  };
}

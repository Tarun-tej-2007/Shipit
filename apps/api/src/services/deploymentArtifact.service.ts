import type { Readable } from 'node:stream';
import type { DeploymentArtifact } from '@prisma/client';
import type { DeploymentArtifactDTO } from '@shipit/shared';
import {
  computeArtifactStaleTempMaxAgeMs,
  DEFAULT_ARTIFACT_UPLOAD_TIMEOUT_MS,
} from '../config/artifactStorage.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { deploymentRepository } from '../repositories/deployment.repository.js';
import { deploymentArtifactRepository } from '../repositories/deploymentArtifact.repository.js';
import { AppError, ConflictError, NotFoundError } from '../utils/errors.js';
import {
  type ArtifactStorageProvider,
  ArtifactStorageError,
  LocalArtifactStorageAdapter,
  resolveConfiguredArtifactStorage,
  validateSafeArtifactObjectKey,
} from './artifactStorage.js';

export function toDeploymentArtifactDTO(record: DeploymentArtifact): DeploymentArtifactDTO {
  // Never expose internal objectKey, filesystem path, S3 bucket, or workerId in public DTOs.
  return {
    id: record.id,
    deploymentId: record.deploymentId,
    projectId: record.projectId,
    attemptCount: record.attemptCount,
    storageProvider: record.storageProvider,
    state: record.state,
    sha256Digest: record.sha256Digest,
    manifestSha256: record.manifestSha256,
    totalBytes: record.totalBytes,
    uncompressedBytes: record.uncompressedBytes,
    fileCount: record.fileCount,
    outputDirectory: record.outputDirectory,
    contentType: record.contentType,
    failureCode: record.failureCode,
    failureMessage: record.failureMessage,
    uploadedAt: record.uploadedAt ? record.uploadedAt.toISOString() : null,
    verifiedAt: record.verifiedAt ? record.verifiedAt.toISOString() : null,
    expiresAt: record.expiresAt ? record.expiresAt.toISOString() : null,
    deletedAt: record.deletedAt ? record.deletedAt.toISOString() : null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

export interface OpenedArtifactDownload {
  readonly artifact: DeploymentArtifactDTO;
  readonly filename: string;
  readonly contentType: string;
  readonly contentLength: number;
  readonly sha256Digest: string;
  readonly stream: Readable;
}

export interface ArtifactReconciliationSummary {
  readonly expiredTransitioned: number;
  readonly tombstonePassesCompleted: number;
  readonly deletedObjects: number;
  readonly staleTempFilesRemoved: number;
  readonly failedDeletes: number;
}

export interface CreateDeploymentArtifactServiceDeps {
  readonly storageProvider?: ArtifactStorageProvider | null;
  readonly cleanupGraceMs?: number;
  readonly uploadTimeoutMs?: number;
  readonly maxTombstoneBackoffMs?: number;
  readonly cleanupClaimLeaseMs?: number;
  readonly staleTempFileMaxAgeMs?: number;
}

export interface DeploymentArtifactService {
  getArtifactMetadata(projectId: string, deploymentId: string): Promise<DeploymentArtifactDTO>;
  openArtifactDownload(projectId: string, deploymentId: string): Promise<OpenedArtifactDownload>;
  reconcileOrphanedAndExpiredArtifacts(limit?: number): Promise<ArtifactReconciliationSummary>;
  purgeProjectArtifactsForDeletion(projectId: string): Promise<{ deletedObjects: number; retiredRows: number }>;
}

function buildSafeArtifactDownloadFilename(deploymentId: string, commitSha: string): string {
  const cleanSha = commitSha.replace(/[^a-fA-F0-9]/g, '').slice(0, 8).toLowerCase() || 'build';
  const cleanDep = deploymentId.replace(/[^a-fA-F0-9]/g, '').slice(0, 8).toLowerCase() || 'artifact';
  return `shipit-artifact-${cleanSha}-${cleanDep}.tar.gz`;
}

export function createDeploymentArtifactService(
  deps: CreateDeploymentArtifactServiceDeps = {},
): DeploymentArtifactService {
  const resolveStorage = (): ArtifactStorageProvider => {
    if (deps.storageProvider) {
      return deps.storageProvider;
    }
    const configured = resolveConfiguredArtifactStorage(env.artifactStorage);
    if (!configured) {
      throw new AppError(
        'Artifact storage is not configured on this server',
        503,
        'ARTIFACT_STORAGE_UNCONFIGURED',
      );
    }
    return configured.provider;
  };

  return {
    async getArtifactMetadata(
      projectId: string,
      deploymentId: string,
    ): Promise<DeploymentArtifactDTO> {
      const deployment = await deploymentRepository.findByIdAndProjectId(projectId, deploymentId);
      if (!deployment) {
        throw new NotFoundError('Deployment not found', 'DEPLOYMENT_NOT_FOUND');
      }

      const artifact = await deploymentArtifactRepository.findDisplayArtifactByDeploymentId(
        projectId,
        deploymentId,
      );
      if (!artifact) {
        throw new NotFoundError('Build artifact not found', 'ARTIFACT_NOT_FOUND');
      }

      return toDeploymentArtifactDTO(artifact);
    },

    async openArtifactDownload(
      projectId: string,
      deploymentId: string,
    ): Promise<OpenedArtifactDownload> {
      const deployment = await deploymentRepository.findByIdAndProjectId(projectId, deploymentId);
      if (!deployment) {
        throw new NotFoundError('Deployment not found', 'DEPLOYMENT_NOT_FOUND');
      }

      const record = await deploymentArtifactRepository.findDownloadableArtifactStatusByDeploymentId(
        projectId,
        deploymentId,
      );
      if (!record) {
        throw new NotFoundError('Build artifact not found', 'ARTIFACT_NOT_FOUND');
      }

      if (record.state === 'UPLOADING') {
        throw new ConflictError('Build artifact upload is still in progress', 'ARTIFACT_NOT_READY');
      }
      if (record.state === 'FAILED') {
        throw new ConflictError('Build artifact upload or verification failed', 'ARTIFACT_FAILED');
      }
      if (record.state === 'DELETED') {
        throw new AppError('Build artifact has been deleted', 410, 'ARTIFACT_DELETED');
      }
      if (record.state === 'EXPIRED' || record.is_expired_now) {
        throw new AppError('Build artifact retention period has expired', 410, 'ARTIFACT_EXPIRED');
      }

      const storage = resolveStorage();
      if (record.storageProvider !== storage.providerName) {
        throw new AppError(
          'Artifact storage provider mismatch for requested artifact',
          503,
          'ARTIFACT_STORAGE_UNAVAILABLE',
        );
      }

      let safeKey: string;
      try {
        safeKey = validateSafeArtifactObjectKey(record.objectKey);
      } catch {
        throw new AppError('Artifact storage key validation failed', 500, 'ARTIFACT_INVALID_STATE');
      }

      try {
        const opened = await storage.getObjectStream({
          objectKey: safeKey,
          expectedSha256: record.sha256Digest,
        });

        if (opened.contentLength !== null && opened.contentLength !== record.totalBytes) {
          opened.stream.destroy();
          throw new AppError(
            'Artifact byte size failed integrity verification',
            502,
            'ARTIFACT_INTEGRITY_MISMATCH',
          );
        }

        return {
          artifact: toDeploymentArtifactDTO(record),
          filename: buildSafeArtifactDownloadFilename(deployment.id, deployment.commitSha),
          contentType: 'application/gzip',
          contentLength: record.totalBytes,
          sha256Digest: record.sha256Digest,
          stream: opened.stream,
        };
      } catch (err) {
        if (err instanceof AppError) {
          throw err;
        }
        if (err instanceof ArtifactStorageError) {
          if (err.code === 'ARTIFACT_NOT_FOUND') {
            throw new NotFoundError('Build artifact object not found', 'ARTIFACT_NOT_FOUND');
          }
          if (err.code === 'ARTIFACT_INTEGRITY_MISMATCH') {
            throw new AppError('Build artifact integrity verification failed', 502, 'ARTIFACT_INTEGRITY_MISMATCH');
          }
          throw new AppError('Artifact storage is temporarily unavailable', 503, 'ARTIFACT_STORAGE_UNAVAILABLE');
        }
        throw err;
      }
    },

    async reconcileOrphanedAndExpiredArtifacts(
      limit = 25,
    ): Promise<ArtifactReconciliationSummary> {
      const configured = deps.storageProvider
        ? { provider: deps.storageProvider, config: null }
        : resolveConfiguredArtifactStorage(env.artifactStorage);
      const storage = configured?.provider ?? null;
      if (!storage) {
        return {
          expiredTransitioned: 0,
          tombstonePassesCompleted: 0,
          deletedObjects: 0,
          staleTempFilesRemoved: 0,
          failedDeletes: 0,
        };
      }

      const cleanupGraceMs = deps.cleanupGraceMs ?? configured?.config?.cleanupGraceMs;
      const maxTombstoneBackoffMs = deps.maxTombstoneBackoffMs;
      const cleanupClaimLeaseMs = deps.cleanupClaimLeaseMs;
      const effectiveUploadTimeoutMs =
        deps.uploadTimeoutMs ??
        configured?.config?.uploadTimeoutMs ??
        DEFAULT_ARTIFACT_UPLOAD_TIMEOUT_MS;
      const staleTempFileMaxAgeMs =
        deps.staleTempFileMaxAgeMs !== undefined
          ? Math.max(0, Math.trunc(deps.staleTempFileMaxAgeMs))
          : computeArtifactStaleTempMaxAgeMs(effectiveUploadTimeoutMs);

      const expired = await deploymentArtifactRepository.markExpiredAvailableArtifactsSafely(limit);
      const candidates = await deploymentArtifactRepository.fenceOrphanedArtifactsForCleanupSafely({
        limit,
        ...(cleanupGraceMs !== undefined ? { cleanupGraceMs } : {}),
        ...(cleanupClaimLeaseMs !== undefined ? { claimLeaseMs: cleanupClaimLeaseMs } : {}),
      });

      let tombstonePassesCompleted = 0;
      let deletedObjects = 0;
      let failedDeletes = 0;

      for (const candidate of candidates) {
        if (candidate.storageProvider !== storage.providerName) {
          await deploymentArtifactRepository
            .releaseFailedCleanupClaimSafely({
              artifactId: candidate.id,
              claimToken: candidate.claimToken,
            })
            .catch(() => undefined);
          continue;
        }

        try {
          const cleanKey = validateSafeArtifactObjectKey(candidate.objectKey);
          await storage.deleteObject({ objectKey: cleanKey });
          const outcome = await deploymentArtifactRepository.recordCleanupDeleteAttemptSafely({
            artifactId: candidate.id,
            claimToken: candidate.claimToken,
            preserveFailedState: candidate.state === 'FAILED',
            allowRetire: candidate.allowRetire,
            ...(cleanupGraceMs !== undefined ? { cleanupGraceMs } : {}),
            ...(maxTombstoneBackoffMs !== undefined ? { maxBackoffMs: maxTombstoneBackoffMs } : {}),
            currentAttemptCount: candidate.cleanupAttempts,
          });
          if (outcome.retired) {
            deletedObjects += 1;
          } else if (outcome.applied) {
            tombstonePassesCompleted += 1;
          }
        } catch {
          failedDeletes += 1;
          await deploymentArtifactRepository
            .releaseFailedCleanupClaimSafely({
              artifactId: candidate.id,
              claimToken: candidate.claimToken,
            })
            .catch(() => undefined);
          logger.warn(
            {
              artifactId: candidate.id,
              deploymentId: candidate.deploymentId,
              projectId: candidate.projectId,
            },
            'Failed deleting orphaned or expired artifact object; will retry on next sweep',
          );
        }
      }

      let staleTempFilesRemoved = 0;
      if (storage instanceof LocalArtifactStorageAdapter) {
        try {
          const protectedObjectKeys =
            await deploymentArtifactRepository.listActiveUploadingObjectKeysSafely();
          staleTempFilesRemoved = await storage
            .sweepStaleTempFiles(staleTempFileMaxAgeMs, { protectedObjectKeys })
            .catch(() => 0);
        } catch {
          // Fail closed: skip sweeping if active UPLOADING leases cannot be queried from PostgreSQL.
          staleTempFilesRemoved = 0;
        }
      }

      return {
        expiredTransitioned: expired.length,
        tombstonePassesCompleted,
        deletedObjects,
        staleTempFilesRemoved,
        failedDeletes,
      };
    },

    async purgeProjectArtifactsForDeletion(
      projectId: string,
    ): Promise<{ deletedObjects: number; retiredRows: number }> {
      const prepared = await deploymentArtifactRepository.prepareProjectArtifactsForPurgeSafely(
        projectId,
      );
      if (prepared.blockedByActiveUpload) {
        throw new ConflictError(
          'Cannot purge project artifacts while a deployment upload lease is active',
          'PROJECT_ARTIFACT_UPLOAD_IN_PROGRESS',
        );
      }

      const allArtifacts = [...prepared.completedArtifacts, ...prepared.tombstoneArtifacts];
      let storage: ArtifactStorageProvider | null = null;
      if (allArtifacts.length > 0) {
        storage = resolveStorage();
        for (const art of allArtifacts) {
          if (art.storageProvider !== storage.providerName) {
            throw new AppError(
              'Artifact storage provider mismatch while purging project artifacts',
              503,
              'ARTIFACT_STORAGE_UNAVAILABLE',
            );
          }
        }
      }

      const deletedCompletedIds: string[] = [];
      for (const art of prepared.completedArtifacts) {
        const cleanKey = validateSafeArtifactObjectKey(art.objectKey);
        await storage!.deleteObject({ objectKey: cleanKey });
        deletedCompletedIds.push(art.id);
      }

      // Run idempotent delete checks for FAILED tombstones WITHOUT retiring them (`deleted_at` stays NULL).
      for (const tomb of prepared.tombstoneArtifacts) {
        const cleanKey = validateSafeArtifactObjectKey(tomb.objectKey);
        await storage!.deleteObject({ objectKey: cleanKey });
        await deploymentArtifactRepository.recordTombstoneCheckWithoutRetireSafely(tomb.id);
      }

      const finalized = await deploymentArtifactRepository.finalizePurgedCompletedArtifactsSafely({
        projectId,
        deletedCompletedIds,
      });
      if (finalized.blockedByActiveUpload) {
        throw new ConflictError(
          'Cannot purge project artifacts while a deployment upload lease is active',
          'PROJECT_ARTIFACT_UPLOAD_IN_PROGRESS',
        );
      }
      if (finalized.hasUnresolvedTombstones) {
        throw new ConflictError(
          'Cannot hard-delete project while unresolved failed-upload artifact tombstones remain under reconciliation',
          'PROJECT_ARTIFACT_CLEANUP_PENDING',
        );
      }

      return {
        deletedObjects: deletedCompletedIds.length,
        retiredRows: finalized.retiredCount,
      };
    },
  };
}

export const deploymentArtifactService = createDeploymentArtifactService();

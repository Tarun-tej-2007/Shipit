import crypto from 'node:crypto';
import {
  type ArtifactStorageProvider,
  type DeploymentArtifact,
  type DeploymentArtifactState,
  type DeploymentStatus,
  Prisma,
} from '@prisma/client';
import {
  DEFAULT_ARTIFACT_CLEANUP_CLAIM_LEASE_MS,
  DEFAULT_ARTIFACT_CLEANUP_GRACE_MS,
  DEFAULT_ARTIFACT_MAX_BACKOFF_MS,
} from '../config/artifactStorage.js';
import { redactGitHubSecrets } from '../integrations/github/github.errors.js';
import { prisma } from './prisma.js';

export interface ReserveArtifactUploadParams {
  readonly artifactId: string;
  readonly projectId: string;
  readonly deploymentId: string;
  readonly attemptCount: number;
  readonly workerId: string;
  readonly leaseToken: string;
  readonly storageProvider: ArtifactStorageProvider;
  readonly objectKey: string;
  readonly sha256Digest: string;
  readonly manifestSha256: string;
  readonly totalBytes: number;
  readonly uncompressedBytes: number;
  readonly fileCount: number;
  readonly outputDirectory: string;
  readonly contentType?: string;
}

export type ReserveArtifactUploadResult =
  | { readonly reserved: true; readonly artifact: DeploymentArtifact }
  | {
      readonly reserved: false;
      readonly reason: 'NOT_FOUND' | 'LEASE_LOST' | 'LEASE_EXPIRED' | 'CANCEL_REQUESTED' | 'INVALID_STATUS';
    };

export interface MarkArtifactUploadFailedParams {
  readonly artifactId: string;
  readonly deploymentId: string;
  readonly projectId: string;
  readonly attemptCount: number;
  readonly failureCode: string;
  readonly failureMessage: string;
  readonly cleanupGraceMs?: number;
}

export interface PublishArtifactInTxParams {
  readonly artifactId: string;
  readonly deploymentId: string;
  readonly projectId: string;
  readonly attemptCount: number;
  readonly retentionDays: number;
}

export interface OrphanCleanupCandidate {
  readonly id: string;
  readonly projectId: string;
  readonly deploymentId: string;
  readonly objectKey: string;
  readonly storageProvider: ArtifactStorageProvider;
  readonly state: DeploymentArtifactState;
  readonly claimToken: string;
  readonly cleanupAttempts: number;
  readonly allowRetire: boolean;
}

export interface ExpiredArtifactCandidate {
  readonly id: string;
  readonly objectKey: string;
  readonly storageProvider: ArtifactStorageProvider;
}

function sanitizeCode(code: string): string {
  const cleaned = code
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : 'ARTIFACT_UPLOAD_FAILED';
}

function sanitizeMessage(message: string): string {
  const cleaned = redactGitHubSecrets(message).trim();
  return (cleaned.length > 0 ? cleaned : 'Artifact upload failed').slice(0, 300);
}

interface LockedDeploymentLeaseCheckRow {
  id: string;
  status: DeploymentStatus;
  attempt_count: number;
  worker_id: string | null;
  lease_token: string | null;
  lease_expired: boolean;
  cancel_requested_at: Date | null;
}

interface LockedCleanupArtifactRow {
  id: string;
  project_id: string;
  deployment_id: string;
  object_key: string;
  storage_provider: ArtifactStorageProvider;
  state: DeploymentArtifactState;
  cleanup_attempts: number;
  horizon_elapsed: boolean;
}

function normalizeCleanupGraceMs(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw) || raw < 0) {
    return DEFAULT_ARTIFACT_CLEANUP_GRACE_MS;
  }
  return Math.min(900_000, Math.trunc(raw));
}

function normalizeMaxBackoffMs(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw) || raw < 10) {
    return DEFAULT_ARTIFACT_MAX_BACKOFF_MS;
  }
  return Math.min(24 * 60 * 60 * 1000, Math.trunc(raw));
}

function normalizeClaimLeaseMs(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_ARTIFACT_CLEANUP_CLAIM_LEASE_MS;
  }
  return Math.max(500, Math.min(300_000, Math.trunc(raw)));
}

const ARTIFACT_RETURNING_COLUMNS = Prisma.sql`
  id,
  project_id AS "projectId",
  deployment_id AS "deploymentId",
  attempt_count AS "attemptCount",
  worker_id AS "workerId",
  storage_provider AS "storageProvider",
  object_key AS "objectKey",
  state,
  sha256_digest AS "sha256Digest",
  manifest_sha256 AS "manifestSha256",
  total_bytes AS "totalBytes",
  uncompressed_bytes AS "uncompressedBytes",
  file_count AS "fileCount",
  output_directory AS "outputDirectory",
  content_type AS "contentType",
  failure_code AS "failureCode",
  failure_message AS "failureMessage",
  uploaded_at AS "uploadedAt",
  verified_at AS "verifiedAt",
  expires_at AS "expiresAt",
  cleanup_after AS "cleanupAfter",
  tombstone_until AS "tombstoneUntil",
  tombstone_checked_at AS "tombstoneCheckedAt",
  cleanup_attempts AS "cleanupAttempts",
  cleanup_claim_token AS "cleanupClaimToken",
  cleanup_claimed_until AS "cleanupClaimedUntil",
  deleted_at AS "deletedAt",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

export async function publishUploadedArtifactInTx(
  tx: Prisma.TransactionClient,
  params: PublishArtifactInTxParams,
): Promise<DeploymentArtifact | null> {
  const safeRetentionDays = Math.max(1, Math.min(365, Math.trunc(params.retentionDays)));

  const updated = await tx.$queryRaw<DeploymentArtifact[]>`
    UPDATE deployment_artifacts
    SET
      state = 'AVAILABLE'::"DeploymentArtifactState",
      uploaded_at = COALESCE(uploaded_at, (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)),
      verified_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3),
      expires_at = ((clock_timestamp() AT TIME ZONE 'UTC') + (${safeRetentionDays}::bigint * interval '1 day'))::timestamp(3),
      updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
    WHERE id = ${params.artifactId}::uuid
      AND deployment_id = ${params.deploymentId}::uuid
      AND project_id = ${params.projectId}::uuid
      AND attempt_count = ${params.attemptCount}
      AND state = 'UPLOADING'::"DeploymentArtifactState"
    RETURNING ${ARTIFACT_RETURNING_COLUMNS}
  `;

  return updated[0] ?? null;
}

export const deploymentArtifactRepository = {
  async reserveUploadWithLeaseSafely(
    params: ReserveArtifactUploadParams,
  ): Promise<ReserveArtifactUploadResult> {
    return prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<LockedDeploymentLeaseCheckRow[]>`
        SELECT
          id,
          status,
          attempt_count,
          worker_id,
          lease_token,
          (lease_expires_at IS NULL OR lease_expires_at <= (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)) AS lease_expired,
          cancel_requested_at
        FROM deployments
        WHERE id = ${params.deploymentId}::uuid
          AND project_id = ${params.projectId}::uuid
        FOR UPDATE
      `;

      const row = rows[0];
      if (!row) {
        return { reserved: false, reason: 'NOT_FOUND' };
      }

      if (
        row.worker_id !== params.workerId ||
        row.lease_token !== params.leaseToken ||
        row.attempt_count !== params.attemptCount
      ) {
        return { reserved: false, reason: 'LEASE_LOST' };
      }

      if (row.lease_expired) {
        return { reserved: false, reason: 'LEASE_EXPIRED' };
      }

      if (row.status === 'CANCELLING' || row.cancel_requested_at !== null) {
        return { reserved: false, reason: 'CANCEL_REQUESTED' };
      }

      if (row.status !== 'RUNNING') {
        return { reserved: false, reason: 'INVALID_STATUS' };
      }

      const artifact = await tx.deploymentArtifact.create({
        data: {
          id: params.artifactId,
          projectId: params.projectId,
          deploymentId: params.deploymentId,
          attemptCount: params.attemptCount,
          workerId: params.workerId,
          storageProvider: params.storageProvider,
          objectKey: params.objectKey,
          state: 'UPLOADING',
          sha256Digest: params.sha256Digest,
          manifestSha256: params.manifestSha256,
          totalBytes: params.totalBytes,
          uncompressedBytes: params.uncompressedBytes,
          fileCount: params.fileCount,
          outputDirectory: params.outputDirectory,
          contentType: params.contentType ?? 'application/gzip',
        },
      });

      return { reserved: true, artifact };
    });
  },

  async markUploadFailedSafely(params: MarkArtifactUploadFailedParams): Promise<boolean> {
    const code = sanitizeCode(params.failureCode);
    const message = sanitizeMessage(params.failureMessage);
    const safeGraceMs = normalizeCleanupGraceMs(params.cleanupGraceMs);

    const result = await prisma.$executeRaw`
      UPDATE deployment_artifacts
      SET
        state = 'FAILED'::"DeploymentArtifactState",
        failure_code = ${code},
        failure_message = ${message},
        cleanup_after = COALESCE(
          cleanup_after,
          ((clock_timestamp() AT TIME ZONE 'UTC') + (${safeGraceMs}::bigint * interval '1 millisecond'))::timestamp(3)
        ),
        tombstone_until = NULL,
        updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
      WHERE id = ${params.artifactId}::uuid
        AND deployment_id = ${params.deploymentId}::uuid
        AND project_id = ${params.projectId}::uuid
        AND attempt_count = ${params.attemptCount}
        AND state = 'UPLOADING'::"DeploymentArtifactState"
    `;

    return result > 0;
  },

  async findDownloadableArtifactStatusByDeploymentId(
    projectId: string,
    deploymentId: string,
  ): Promise<(DeploymentArtifact & { readonly is_expired_now: boolean }) | null> {
    const rows = await prisma.$queryRaw<
      Array<DeploymentArtifact & { readonly is_expired_now: boolean }>
    >`
      SELECT
        ${ARTIFACT_RETURNING_COLUMNS},
        (expires_at IS NOT NULL AND expires_at <= (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)) AS is_expired_now
      FROM deployment_artifacts
      WHERE project_id = ${projectId}::uuid
        AND deployment_id = ${deploymentId}::uuid
      ORDER BY
        CASE WHEN state = 'AVAILABLE'::"DeploymentArtifactState" THEN 0 ELSE 1 END ASC,
        created_at DESC,
        id DESC
      LIMIT 1
    `;
    return rows[0] ?? null;
  },

  async findDisplayArtifactByDeploymentId(
    projectId: string,
    deploymentId: string,
  ): Promise<DeploymentArtifact | null> {
    const rows = await prisma.$queryRaw<DeploymentArtifact[]>`
      SELECT ${ARTIFACT_RETURNING_COLUMNS}
      FROM deployment_artifacts
      WHERE project_id = ${projectId}::uuid
        AND deployment_id = ${deploymentId}::uuid
      ORDER BY
        CASE WHEN state = 'AVAILABLE'::"DeploymentArtifactState" THEN 0 ELSE 1 END ASC,
        created_at DESC,
        id DESC
      LIMIT 1
    `;
    return rows[0] ?? null;
  },

  async findLatestDisplayArtifactsByDeploymentIds(
    projectId: string,
    deploymentIds: ReadonlyArray<string>,
  ): Promise<Map<string, DeploymentArtifact>> {
    if (deploymentIds.length === 0) {
      return new Map();
    }

    const rows = await prisma.$queryRaw<DeploymentArtifact[]>`
      SELECT DISTINCT ON (deployment_id) ${ARTIFACT_RETURNING_COLUMNS}
      FROM deployment_artifacts
      WHERE project_id = ${projectId}::uuid
        AND deployment_id = ANY(${Prisma.sql`ARRAY[${Prisma.join(deploymentIds.map((id) => Prisma.sql`${id}::uuid`))}]`})
      ORDER BY
        deployment_id,
        CASE WHEN state = 'AVAILABLE'::"DeploymentArtifactState" THEN 0 ELSE 1 END ASC,
        created_at DESC,
        id DESC
    `;

    const map = new Map<string, DeploymentArtifact>();
    for (const row of rows) {
      map.set(row.deploymentId, row);
    }
    return map;
  },

  /**
   * Atomically fences abandoned UPLOADING artifacts as FAILED (retaining persistent tombstones
   * indefinitely with `deleted_at = NULL`) and claims eligible FAILED / EXPIRED rows under a
   * short `cleanup_claim_token` + `cleanup_claimed_until` lease using `FOR UPDATE OF a SKIP LOCKED`.
   * Never retires FAILED upload tombstones solely on elapsed time; EXPIRED artifacts retire
   * (`EXPIRED -> DELETED`) after storage object deletion because their upload already committed cleanly.
   */
  async fenceOrphanedArtifactsForCleanupSafely(
    options:
      | number
      | {
          readonly limit?: number;
          readonly cleanupGraceMs?: number;
          readonly claimLeaseMs?: number;
        } = 25,
  ): Promise<OrphanCleanupCandidate[]> {
    const rawLimit = typeof options === 'number' ? options : (options.limit ?? 25);
    const safeGraceMs = normalizeCleanupGraceMs(
      typeof options === 'number' ? undefined : options.cleanupGraceMs,
    );
    const safeClaimLeaseMs = normalizeClaimLeaseMs(
      typeof options === 'number' ? undefined : options.claimLeaseMs,
    );
    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(rawLimit)));

    return prisma.$transaction(async (tx) => {
      const orphanedUploading = await tx.$queryRaw<Array<{ readonly id: string }>>`
        SELECT a.id
        FROM deployment_artifacts a
        INNER JOIN deployments d ON d.id = a.deployment_id AND d.project_id = a.project_id
        WHERE a.state = 'UPLOADING'::"DeploymentArtifactState"
          AND a.deleted_at IS NULL
          AND (
            d.status IN ('QUEUED', 'SUCCEEDED', 'FAILED', 'CANCELLED')
            OR d.attempt_count <> a.attempt_count
            OR d.worker_id IS DISTINCT FROM a.worker_id
            OR d.lease_expires_at IS NULL
            OR d.lease_expires_at <= (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          )
        ORDER BY a.created_at ASC
        FOR UPDATE OF a SKIP LOCKED
        LIMIT ${boundedLimit}
      `;

      for (const row of orphanedUploading) {
        await tx.$executeRaw`
          UPDATE deployment_artifacts
          SET
            state = 'FAILED'::"DeploymentArtifactState",
            failure_code = COALESCE(failure_code, 'ARTIFACT_UPLOAD_ORPHANED'),
            failure_message = COALESCE(failure_message, 'Artifact upload did not complete before attempt ended or lease expired'),
            cleanup_after = COALESCE(
              cleanup_after,
              ((clock_timestamp() AT TIME ZONE 'UTC') + (${safeGraceMs}::bigint * interval '1 millisecond'))::timestamp(3)
            ),
            tombstone_until = NULL,
            updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          WHERE id = ${row.id}::uuid
            AND state = 'UPLOADING'::"DeploymentArtifactState"
        `;
      }

      const eligibleRows = await tx.$queryRaw<
        Array<Omit<LockedCleanupArtifactRow, 'horizon_elapsed'>>
      >`
        SELECT
          a.id,
          a.project_id,
          a.deployment_id,
          a.object_key,
          a.storage_provider,
          a.state,
          a.cleanup_attempts
        FROM deployment_artifacts a
        WHERE a.state IN ('FAILED'::"DeploymentArtifactState", 'EXPIRED'::"DeploymentArtifactState")
          AND a.deleted_at IS NULL
          AND (
            a.cleanup_claimed_until IS NULL
            OR a.cleanup_claimed_until <= (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          )
          AND (
            a.state = 'EXPIRED'::"DeploymentArtifactState"
            OR a.tombstone_checked_at IS NULL
            OR a.cleanup_after IS NULL
            OR a.cleanup_after <= (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          )
        ORDER BY COALESCE(a.cleanup_after, a.updated_at) ASC, a.id ASC
        FOR UPDATE OF a SKIP LOCKED
        LIMIT ${boundedLimit}
      `;

      const candidates: OrphanCleanupCandidate[] = [];
      for (const row of eligibleRows) {
        const claimToken = crypto.randomUUID();
        await tx.$executeRaw`
          UPDATE deployment_artifacts
          SET
            cleanup_claim_token = ${claimToken},
            cleanup_claimed_until = ((clock_timestamp() AT TIME ZONE 'UTC') + (${safeClaimLeaseMs}::bigint * interval '1 millisecond'))::timestamp(3),
            updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          WHERE id = ${row.id}::uuid
            AND deleted_at IS NULL
        `;

        candidates.push({
          id: row.id,
          projectId: row.project_id,
          deploymentId: row.deployment_id,
          objectKey: row.object_key,
          storageProvider: row.storage_provider,
          state: row.state,
          claimToken,
          cleanupAttempts: row.cleanup_attempts,
          // Failed/abandoned uploads keep persistent tombstones indefinitely (`deleted_at = NULL`);
          // only EXPIRED artifacts (whose uploads finished when published AVAILABLE) retire to DELETED.
          allowRetire: row.state === 'EXPIRED',
        });
      }

      return candidates;
    });
  },

  /**
   * Transitions AVAILABLE artifacts whose PostgreSQL clock-authoritative `expires_at`
   * has elapsed into `EXPIRED` so downloads stop immediately prior to storage deletion.
   */
  async markExpiredAvailableArtifactsSafely(limit = 25): Promise<ExpiredArtifactCandidate[]> {
    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit)));

    return prisma.$transaction(async (tx) => {
      const expired = await tx.$queryRaw<
        Array<{ id: string; object_key: string; storage_provider: ArtifactStorageProvider }>
      >`
        WITH target AS (
          SELECT id
          FROM deployment_artifacts
          WHERE state = 'AVAILABLE'::"DeploymentArtifactState"
            AND expires_at IS NOT NULL
            AND expires_at <= (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          ORDER BY expires_at ASC
          FOR UPDATE SKIP LOCKED
          LIMIT ${boundedLimit}
        )
        UPDATE deployment_artifacts a
        SET
          state = 'EXPIRED'::"DeploymentArtifactState",
          updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
        FROM target
        WHERE a.id = target.id
        RETURNING a.id, a.object_key, a.storage_provider
      `;

      return expired.map((row) => ({
        id: row.id,
        objectKey: row.object_key,
        storageProvider: row.storage_provider,
      }));
    });
  },

  async recordCleanupDeleteAttemptSafely(params: {
    readonly artifactId: string;
    readonly claimToken: string;
    readonly preserveFailedState?: boolean;
    readonly allowRetire: boolean;
    readonly cleanupGraceMs?: number;
    readonly maxBackoffMs?: number;
    readonly currentAttemptCount: number;
  }): Promise<{ readonly applied: boolean; readonly retired: boolean }> {
    const preserveFailed = params.preserveFailedState ?? false;
    const allowRetire = params.allowRetire;
    const baseDelayMs = Math.max(10, normalizeCleanupGraceMs(params.cleanupGraceMs));
    const maxStepDelayMs = normalizeMaxBackoffMs(params.maxBackoffMs);
    const exponent = Math.min(12, Math.max(0, params.currentAttemptCount));
    const nextBackoffMs = Math.min(maxStepDelayMs, baseDelayMs * 2 ** exponent);

    const rows = await prisma.$queryRaw<Array<{ readonly finalized: boolean }>>`
      UPDATE deployment_artifacts
      SET
        state = CASE
          WHEN ${allowRetire}
            AND NOT ${preserveFailed}
            AND state = 'EXPIRED'::"DeploymentArtifactState"
          THEN 'DELETED'::"DeploymentArtifactState"
          ELSE state
        END,
        deleted_at = CASE
          WHEN ${allowRetire} AND state = 'EXPIRED'::"DeploymentArtifactState"
          THEN COALESCE(deleted_at, (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3))
          ELSE deleted_at
        END,
        tombstone_checked_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3),
        cleanup_attempts = cleanup_attempts + 1,
        cleanup_after = CASE
          WHEN ${allowRetire} AND state = 'EXPIRED'::"DeploymentArtifactState"
          THEN NULL
          ELSE ((clock_timestamp() AT TIME ZONE 'UTC') + (${nextBackoffMs}::bigint * interval '1 millisecond'))::timestamp(3)
        END,
        cleanup_claim_token = NULL,
        cleanup_claimed_until = NULL,
        updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
      WHERE id = ${params.artifactId}::uuid
        AND cleanup_claim_token = ${params.claimToken}
        AND deleted_at IS NULL
        AND state IN ('FAILED'::"DeploymentArtifactState", 'EXPIRED'::"DeploymentArtifactState", 'DELETED'::"DeploymentArtifactState")
      RETURNING (deleted_at IS NOT NULL) AS finalized
    `;

    const row = rows[0];
    if (!row) {
      return { applied: false, retired: false };
    }
    return { applied: true, retired: row.finalized };
  },

  async releaseFailedCleanupClaimSafely(params: {
    readonly artifactId: string;
    readonly claimToken: string;
  }): Promise<void> {
    await prisma.$executeRaw`
      UPDATE deployment_artifacts
      SET
        cleanup_claim_token = NULL,
        cleanup_claimed_until = NULL,
        updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
      WHERE id = ${params.artifactId}::uuid
        AND cleanup_claim_token = ${params.claimToken}
        AND deleted_at IS NULL
    `;
  },

  async listAllProjectArtifactsForCleanup(projectId: string): Promise<
    Array<{
      readonly id: string;
      readonly objectKey: string;
      readonly storageProvider: ArtifactStorageProvider;
      readonly state: DeploymentArtifactState;
    }>
  > {
    const rows = await prisma.$queryRaw<
      Array<{
        readonly id: string;
        readonly object_key: string;
        readonly storage_provider: ArtifactStorageProvider;
        readonly state: DeploymentArtifactState;
      }>
    >`
      SELECT id, object_key, storage_provider, state
      FROM deployment_artifacts
      WHERE project_id = ${projectId}::uuid
        AND deleted_at IS NULL
    `;

    return rows.map((row) => ({
      id: row.id,
      objectKey: row.object_key,
      storageProvider: row.storage_provider,
      state: row.state,
    }));
  },

  /**
   * Lists `object_key` values for active `UPLOADING` rows still backed by a valid,
   * unexpired PostgreSQL worker lease so local temporary-file sweeping never deletes
   * a paused or slow active worker's in-progress `.tmp` staging file regardless of age.
   */
  async listActiveUploadingObjectKeysSafely(): Promise<ReadonlySet<string>> {
    const rows = await prisma.$queryRaw<Array<{ readonly object_key: string }>>`
      SELECT a.object_key
      FROM deployment_artifacts a
      INNER JOIN deployments d ON d.id = a.deployment_id AND d.project_id = a.project_id
      WHERE a.state = 'UPLOADING'::"DeploymentArtifactState"
        AND a.deleted_at IS NULL
        AND d.status = 'RUNNING'::"DeploymentStatus"
        AND d.attempt_count = a.attempt_count
        AND d.worker_id IS NOT DISTINCT FROM a.worker_id
        AND d.lease_expires_at IS NOT NULL
        AND d.lease_expires_at > (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
    `;
    return new Set(rows.map((row) => row.object_key));
  },

  /**
   * Inspects project artifacts inside a short transaction before storage deletion:
   * fails closed if any active unexpired `UPLOADING` lease exists, fences dead
   * orphaned `UPLOADING` rows to `FAILED` tombstones, and separates completed
   * (`AVAILABLE` / `EXPIRED`) artifacts from ambiguous `FAILED` tombstones.
   */
  async prepareProjectArtifactsForPurgeSafely(projectId: string): Promise<{
    readonly blockedByActiveUpload: boolean;
    readonly completedArtifacts: Array<{
      readonly id: string;
      readonly objectKey: string;
      readonly storageProvider: ArtifactStorageProvider;
    }>;
    readonly tombstoneArtifacts: Array<{
      readonly id: string;
      readonly objectKey: string;
      readonly storageProvider: ArtifactStorageProvider;
    }>;
  }> {
    return prisma.$transaction(async (tx) => {
      const uploadingRows = await tx.$queryRaw<
        Array<{ readonly id: string; readonly is_active_lease: boolean }>
      >`
        SELECT
          a.id,
          (
            d.status = 'RUNNING'::"DeploymentStatus"
            AND d.attempt_count = a.attempt_count
            AND d.worker_id IS NOT DISTINCT FROM a.worker_id
            AND d.lease_expires_at IS NOT NULL
            AND d.lease_expires_at > (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          ) AS is_active_lease
        FROM deployment_artifacts a
        INNER JOIN deployments d ON d.id = a.deployment_id AND d.project_id = a.project_id
        WHERE a.project_id = ${projectId}::uuid
          AND a.state = 'UPLOADING'::"DeploymentArtifactState"
          AND a.deleted_at IS NULL
        FOR UPDATE OF a
      `;

      if (uploadingRows.some((row) => row.is_active_lease)) {
        return {
          blockedByActiveUpload: true,
          completedArtifacts: [],
          tombstoneArtifacts: [],
        };
      }

      for (const orphan of uploadingRows) {
        await tx.$executeRaw`
          UPDATE deployment_artifacts
          SET
            state = 'FAILED'::"DeploymentArtifactState",
            failure_code = COALESCE(failure_code, 'ARTIFACT_UPLOAD_ORPHANED'),
            failure_message = COALESCE(failure_message, 'Artifact upload did not complete before attempt ended or lease expired'),
            cleanup_after = COALESCE(
              cleanup_after,
              (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
            ),
            tombstone_until = NULL,
            updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          WHERE id = ${orphan.id}::uuid
            AND state = 'UPLOADING'::"DeploymentArtifactState"
        `;
      }

      const rows = await tx.$queryRaw<
        Array<{
          readonly id: string;
          readonly object_key: string;
          readonly storage_provider: ArtifactStorageProvider;
          readonly state: DeploymentArtifactState;
        }>
      >`
        SELECT id, object_key, storage_provider, state
        FROM deployment_artifacts
        WHERE project_id = ${projectId}::uuid
          AND deleted_at IS NULL
          AND state IN (
            'AVAILABLE'::"DeploymentArtifactState",
            'EXPIRED'::"DeploymentArtifactState",
            'FAILED'::"DeploymentArtifactState"
          )
      `;

      const completedArtifacts: Array<{
        readonly id: string;
        readonly objectKey: string;
        readonly storageProvider: ArtifactStorageProvider;
      }> = [];
      const tombstoneArtifacts: Array<{
        readonly id: string;
        readonly objectKey: string;
        readonly storageProvider: ArtifactStorageProvider;
      }> = [];

      for (const row of rows) {
        const entry = {
          id: row.id,
          objectKey: row.object_key,
          storageProvider: row.storage_provider,
        };
        if (row.state === 'FAILED') {
          tombstoneArtifacts.push(entry);
        } else {
          completedArtifacts.push(entry);
        }
      }

      return {
        blockedByActiveUpload: false,
        completedArtifacts,
        tombstoneArtifacts,
      };
    });
  },

  /**
   * Records a successful idempotent delete check on an ambiguous `FAILED` upload tombstone
   * without ever stamping `deleted_at` or retiring the tombstone.
   */
  async recordTombstoneCheckWithoutRetireSafely(artifactId: string): Promise<void> {
    await prisma.$executeRaw`
      UPDATE deployment_artifacts
      SET
        tombstone_checked_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3),
        cleanup_attempts = cleanup_attempts + 1,
        tombstone_until = NULL,
        updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
      WHERE id = ${artifactId}::uuid
        AND state = 'FAILED'::"DeploymentArtifactState"
        AND deleted_at IS NULL
    `;
  },

  /**
   * Retires ONLY completed (`AVAILABLE` / `EXPIRED`) artifacts whose storage deletion
   * succeeded outside DB transactions, never retires `FAILED` tombstones, and reports
   * whether any unresolved `FAILED` tombstones or active `UPLOADING` rows still block
   * project hard deletion.
   */
  async finalizePurgedCompletedArtifactsSafely(params: {
    readonly projectId: string;
    readonly deletedCompletedIds: ReadonlyArray<string>;
  }): Promise<{
    readonly blockedByActiveUpload: boolean;
    readonly hasUnresolvedTombstones: boolean;
    readonly retiredCount: number;
  }> {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id
        FROM deployment_artifacts
        WHERE project_id = ${params.projectId}::uuid
        FOR UPDATE
      `;

      let retiredCount = 0;
      if (params.deletedCompletedIds.length > 0) {
        retiredCount = await tx.$executeRaw`
          UPDATE deployment_artifacts
          SET
            state = 'DELETED'::"DeploymentArtifactState",
            deleted_at = COALESCE(deleted_at, (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)),
            tombstone_checked_at = COALESCE(tombstone_checked_at, (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)),
            cleanup_claim_token = NULL,
            cleanup_claimed_until = NULL,
            updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          WHERE project_id = ${params.projectId}::uuid
            AND id = ANY(${Prisma.sql`ARRAY[${Prisma.join(params.deletedCompletedIds.map((id) => Prisma.sql`${id}::uuid`))}]`})
            AND state IN ('AVAILABLE'::"DeploymentArtifactState", 'EXPIRED'::"DeploymentArtifactState")
            AND deleted_at IS NULL
        `;
      }

      const activeUploads = await tx.$queryRaw<Array<{ readonly id: string }>>`
        SELECT a.id
        FROM deployment_artifacts a
        INNER JOIN deployments d ON d.id = a.deployment_id AND d.project_id = a.project_id
        WHERE a.project_id = ${params.projectId}::uuid
          AND a.state = 'UPLOADING'::"DeploymentArtifactState"
          AND a.deleted_at IS NULL
          AND d.status = 'RUNNING'::"DeploymentStatus"
          AND d.attempt_count = a.attempt_count
          AND d.worker_id IS NOT DISTINCT FROM a.worker_id
          AND d.lease_expires_at IS NOT NULL
          AND d.lease_expires_at > (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
        LIMIT 1
      `;

      if (activeUploads.length > 0) {
        return {
          blockedByActiveUpload: true,
          hasUnresolvedTombstones: true,
          retiredCount,
        };
      }

      const remainingUnreconciled = await tx.$queryRaw<Array<{ readonly id: string }>>`
        SELECT id
        FROM deployment_artifacts
        WHERE project_id = ${params.projectId}::uuid
          AND deleted_at IS NULL
        LIMIT 1
      `;

      return {
        blockedByActiveUpload: false,
        hasUnresolvedTombstones: remainingUnreconciled.length > 0,
        retiredCount,
      };
    });
  },
};

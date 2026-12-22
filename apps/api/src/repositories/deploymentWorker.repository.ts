import crypto from 'node:crypto';
import {
  type Deployment,
  type DeploymentStatus,
  Prisma,
} from '@prisma/client';
import type { DeploymentBuildOutputSummary } from '@shipit/shared';
import { redactGitHubSecrets } from '../integrations/github/github.errors.js';
import {
  appendDeploymentEventInTx,
  assertDeploymentTransition,
} from './deployment.repository.js';
import { publishUploadedArtifactInTx } from './deploymentArtifact.repository.js';
import { prisma } from './prisma.js';

export interface WorkerArtifactOutcomePayload {
  readonly artifactId: string;
  readonly objectKey: string;
  readonly attemptCount: number;
  readonly retentionDays: number;
}

export type WorkerTerminalOrRetryOutcome =
  | {
      readonly outcome: 'SUCCEEDED';
      readonly summary?: string;
      readonly buildLogs?: string | null;
      readonly buildLogsTruncated?: boolean;
      readonly buildDurationMs?: number | null;
      readonly outputSummary?: DeploymentBuildOutputSummary | null;
      readonly artifact?: WorkerArtifactOutcomePayload | null;
    }
  | {
      readonly outcome: 'FAILED';
      readonly failureCode: string;
      readonly failureMessage: string;
      readonly retryable: boolean;
      readonly buildLogs?: string | null;
      readonly buildLogsTruncated?: boolean;
      readonly buildDurationMs?: number | null;
    }
  | {
      readonly outcome: 'CANCELLED';
      readonly reason?: string;
      readonly buildLogs?: string | null;
      readonly buildLogsTruncated?: boolean;
      readonly buildDurationMs?: number | null;
    };

export interface ClaimNextDeploymentParams {
  readonly workerId: string;
  readonly leaseDurationMs: number;
  readonly projectId?: string;
}

export interface ClaimedDeploymentRecord {
  readonly deployment: Deployment;
  readonly leaseToken: string;
}

export interface WorkerLeaseTransitionParams {
  readonly deploymentId: string;
  readonly workerId: string;
  readonly leaseToken: string;
  readonly leaseDurationMs: number;
}

export type MarkRunningResult =
  | { readonly ok: true; readonly deployment: Deployment }
  | {
      readonly ok: false;
      readonly reason: 'NOT_FOUND' | 'LEASE_LOST' | 'LEASE_EXPIRED' | 'CANCEL_REQUESTED' | 'INVALID_STATUS';
    };

export interface RenewLeaseResult {
  readonly renewed: boolean;
  readonly reason?: 'NOT_FOUND' | 'LEASE_LOST' | 'LEASE_EXPIRED' | 'NOT_ACTIVE';
  readonly status: DeploymentStatus | null;
  readonly cancelRequested: boolean;
  readonly leaseExpiresAt: Date | null;
}

export interface CompleteDeploymentWithLeaseParams {
  readonly deploymentId: string;
  readonly workerId: string;
  readonly leaseToken: string;
  readonly result: WorkerTerminalOrRetryOutcome;
}

export type CompleteDeploymentWithLeaseResult =
  | {
      readonly applied: true;
      readonly deployment: Deployment;
    }
  | {
      readonly applied: false;
      readonly reason: 'NOT_FOUND' | 'LEASE_LOST' | 'LEASE_EXPIRED' | 'INVALID_STATUS';
    };

export interface ReclaimExpiredLeasesParams {
  readonly projectId?: string;
  readonly limit?: number;
}

export interface ReclaimedLeaseRecord {
  readonly deploymentId: string;
  readonly projectId: string;
  readonly previousStatus: DeploymentStatus;
  readonly nextStatus: DeploymentStatus;
}

export interface FenceContainerDeploymentParams {
  readonly deploymentId: string;
  readonly expectedAttemptCount: number | null;
  readonly expectedWorkerId: string | null;
}

export type FenceContainerRemovalDecision =
  | {
      readonly removable: true;
      readonly reason:
        | 'NOT_FOUND'
        | 'TERMINAL_OR_QUEUED'
        | 'SUPERSEDED_ATTEMPT'
        | 'LEASE_RECLAIMED';
    }
  | {
      readonly removable: false;
      readonly reason: 'LOCKED_OR_IN_FLIGHT' | 'ACTIVE_LEASE';
    };

export interface DeploymentWorkerRepository {
  reclaimExpiredLeasesSafely(
    params?: ReclaimExpiredLeasesParams,
  ): Promise<ReclaimedLeaseRecord[]>;
  fenceContainerDeploymentForRemovalSafely(
    params: FenceContainerDeploymentParams,
  ): Promise<FenceContainerRemovalDecision>;
  claimNextDeploymentSafely(
    params: ClaimNextDeploymentParams,
  ): Promise<ClaimedDeploymentRecord | null>;
  markRunningSafely(params: WorkerLeaseTransitionParams): Promise<MarkRunningResult>;
  renewLeaseSafely(params: WorkerLeaseTransitionParams): Promise<RenewLeaseResult>;
  completeWithLeaseSafely(
    params: CompleteDeploymentWithLeaseParams,
  ): Promise<CompleteDeploymentWithLeaseResult>;
}

interface LockedExpiredRow {
  id: string;
  project_id: string;
  status: DeploymentStatus;
  attempt_count: number;
  max_attempts: number;
  worker_id: string | null;
  cancel_requested_at: Date | null;
  cancelled_at: Date | null;
}

interface LockedWorkerDeploymentRow {
  id: string;
  project_id: string;
  status: DeploymentStatus;
  attempt_count: number;
  max_attempts: number;
  worker_id: string | null;
  lease_token: string | null;
  lease_expires_at: Date | null;
  lease_expired: boolean;
  started_at: Date | null;
  cancel_requested_at: Date | null;
  cancelled_at: Date | null;
}

function normalizeLeaseDurationMs(leaseDurationMs: number): number {
  if (!Number.isFinite(leaseDurationMs) || leaseDurationMs <= 0) {
    throw new Error('leaseDurationMs must be a positive finite number');
  }
  return Math.max(1, Math.trunc(leaseDurationMs));
}

function generateLeaseToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function sanitizeFailureCode(code: string): string {
  const cleaned = code
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : 'DEPLOYMENT_EXECUTION_FAILED';
}

function sanitizeFailureMessage(message: string): string {
  const redacted = redactGitHubSecrets(message).trim();
  return (redacted.length > 0 ? redacted : 'Deployment execution failed').slice(0, 300);
}

function sanitizeOptionalBuildLogs(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  return redactGitHubSecrets(raw);
}

function normalizeDurationMs(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw) || raw < 0) {
    return null;
  }
  return Math.trunc(raw);
}

async function reclaimExpiredDeploymentRowInTx(
  tx: Prisma.TransactionClient,
  row: LockedExpiredRow,
): Promise<ReclaimedLeaseRecord> {
  await appendDeploymentEventInTx(tx, {
    projectId: row.project_id,
    deploymentId: row.id,
    type: 'DEPLOYMENT_LEASE_EXPIRED',
    actorType: 'SYSTEM',
    workerId: row.worker_id,
    dedupeKey: `lease-expired:${row.attempt_count}:${row.worker_id ?? 'unknown'}`,
    message: `Worker lease expired cleanly for attempt ${row.attempt_count}`,
    metadata: {
      attemptCount: row.attempt_count,
      previousStatus: row.status,
    },
  });

  let nextStatus: DeploymentStatus;
  if (row.status === 'CANCELLING' || row.cancel_requested_at !== null) {
    assertDeploymentTransition(row.status, 'CANCELLED');
    nextStatus = 'CANCELLED';

    await tx.$executeRaw`
      UPDATE deployments
      SET
        status = 'CANCELLED'::"DeploymentStatus",
        cancelled_at = COALESCE(cancelled_at, (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)),
        finished_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3),
        worker_id = NULL,
        lease_token = NULL,
        lease_expires_at = NULL,
        updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
      WHERE id = ${row.id}::uuid
    `;

    await appendDeploymentEventInTx(tx, {
      projectId: row.project_id,
      deploymentId: row.id,
      type: 'DEPLOYMENT_CANCELLED',
      actorType: 'SYSTEM',
      dedupeKey: 'cancelled',
      message: 'Deployment finalized as cancelled after worker lease expiration',
    });
  } else if (row.attempt_count < row.max_attempts) {
    assertDeploymentTransition(row.status, 'QUEUED');
    nextStatus = 'QUEUED';

    await tx.$executeRaw`
      UPDATE deployments
      SET
        status = 'QUEUED'::"DeploymentStatus",
        worker_id = NULL,
        lease_token = NULL,
        lease_expires_at = NULL,
        updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
      WHERE id = ${row.id}::uuid
    `;

    await appendDeploymentEventInTx(tx, {
      projectId: row.project_id,
      deploymentId: row.id,
      type: 'DEPLOYMENT_RETRY_SCHEDULED',
      actorType: 'SYSTEM',
      dedupeKey: `retry-scheduled:${row.attempt_count}`,
      message: `Deployment re-queued after lease expiration (attempt ${row.attempt_count}/${row.max_attempts})`,
      metadata: {
        attemptCount: row.attempt_count,
        maxAttempts: row.max_attempts,
      },
    });
  } else {
    assertDeploymentTransition(row.status, 'FAILED');
    nextStatus = 'FAILED';

    await tx.$executeRaw`
      UPDATE deployments
      SET
        status = 'FAILED'::"DeploymentStatus",
        finished_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3),
        failure_code = 'LEASE_EXPIRED_MAX_ATTEMPTS',
        failure_message = 'Deployment exceeded maximum worker attempts after lease expiration',
        worker_id = NULL,
        lease_token = NULL,
        lease_expires_at = NULL,
        updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
      WHERE id = ${row.id}::uuid
    `;

    await appendDeploymentEventInTx(tx, {
      projectId: row.project_id,
      deploymentId: row.id,
      type: 'DEPLOYMENT_FAILED',
      actorType: 'SYSTEM',
      dedupeKey: `finished:${row.attempt_count}:failed`,
      message: 'Deployment failed after exhausting maximum attempts on expired leases',
      metadata: {
        attemptCount: row.attempt_count,
        maxAttempts: row.max_attempts,
        failureCode: 'LEASE_EXPIRED_MAX_ATTEMPTS',
      },
    });
  }

  return {
    deploymentId: row.id,
    projectId: row.project_id,
    previousStatus: row.status,
    nextStatus,
  };
}

export const deploymentWorkerRepository: DeploymentWorkerRepository = {
  async reclaimExpiredLeasesSafely(
    params: ReclaimExpiredLeasesParams = {},
  ): Promise<ReclaimedLeaseRecord[]> {
    const limit = Math.max(1, Math.min(params.limit ?? 20, 100));

    return prisma.$transaction(async (tx) => {
      const projectFilter = params.projectId
        ? Prisma.sql`AND d.project_id = ${params.projectId}::uuid`
        : Prisma.empty;

      const expiredRows = await tx.$queryRaw<LockedExpiredRow[]>`
        SELECT
          d.id,
          d.project_id,
          d.status,
          d.attempt_count,
          d.max_attempts,
          d.worker_id,
          d.cancel_requested_at,
          d.cancelled_at
        FROM deployments d
        WHERE d.status IN ('CLAIMED', 'RUNNING', 'CANCELLING')
          AND d.lease_expires_at IS NOT NULL
          AND d.lease_expires_at <= (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          ${projectFilter}
        ORDER BY d.lease_expires_at ASC, d.id ASC
        FOR UPDATE OF d SKIP LOCKED
        LIMIT ${limit}
      `;

      const reclaimed: ReclaimedLeaseRecord[] = [];

      for (const row of expiredRows) {
        reclaimed.push(await reclaimExpiredDeploymentRowInTx(tx, row));
      }

      return reclaimed;
    });
  },

  async fenceContainerDeploymentForRemovalSafely(
    params: FenceContainerDeploymentParams,
  ): Promise<FenceContainerRemovalDecision> {
    return prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        Array<LockedExpiredRow & { readonly lease_active: boolean }>
      >`
        SELECT
          d.id,
          d.project_id,
          d.status,
          d.attempt_count,
          d.max_attempts,
          d.worker_id,
          d.cancel_requested_at,
          d.cancelled_at,
          (
            d.lease_expires_at IS NOT NULL
            AND d.lease_expires_at > (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          ) AS lease_active
        FROM deployments d
        WHERE d.id = ${params.deploymentId}::uuid
        FOR UPDATE OF d SKIP LOCKED
      `;

      const row = rows[0];
      if (!row) {
        const present = await tx.$queryRaw<Array<{ readonly present: number }>>`
          SELECT 1 AS present
          FROM deployments
          WHERE id = ${params.deploymentId}::uuid
        `;
        return present.length > 0
          ? { removable: false, reason: 'LOCKED_OR_IN_FLIGHT' }
          : { removable: true, reason: 'NOT_FOUND' };
      }

      if (
        row.status === 'QUEUED' ||
        row.status === 'SUCCEEDED' ||
        row.status === 'FAILED' ||
        row.status === 'CANCELLED'
      ) {
        return { removable: true, reason: 'TERMINAL_OR_QUEUED' };
      }

      const attemptMatches =
        params.expectedAttemptCount === null || params.expectedAttemptCount === row.attempt_count;
      const workerMatches =
        params.expectedWorkerId === null || params.expectedWorkerId === row.worker_id;

      if (!attemptMatches || !workerMatches) {
        return { removable: true, reason: 'SUPERSEDED_ATTEMPT' };
      }

      if (row.lease_active) {
        return { removable: false, reason: 'ACTIVE_LEASE' };
      }

      // Atomically fence the expired attempt before releasing the transaction so
      // no worker can renew this lease after container removal is authorized.
      await reclaimExpiredDeploymentRowInTx(tx, row);
      return { removable: true, reason: 'LEASE_RECLAIMED' };
    });
  },

  async claimNextDeploymentSafely(
    params: ClaimNextDeploymentParams,
  ): Promise<ClaimedDeploymentRecord | null> {
    const durationMs = normalizeLeaseDurationMs(params.leaseDurationMs);

    return prisma.$transaction(async (tx) => {
      const projectFilter = params.projectId
        ? Prisma.sql`AND d.project_id = ${params.projectId}::uuid`
        : Prisma.empty;

      const rows = await tx.$queryRaw<Array<{ id: string; project_id: string; attempt_count: number; max_attempts: number }>>`
        SELECT d.id, d.project_id, d.attempt_count, d.max_attempts
        FROM deployments d
        INNER JOIN projects p ON p.id = d.project_id
        WHERE d.status = 'QUEUED'
          AND p.archived_at IS NULL
          AND d.attempt_count < d.max_attempts
          ${projectFilter}
        ORDER BY d.queued_at ASC, d.id ASC
        FOR UPDATE OF d SKIP LOCKED
        LIMIT 1
      `;

      const target = rows[0];
      if (!target) {
        return null;
      }

      const nextAttempt = target.attempt_count + 1;
      const leaseToken = generateLeaseToken();

      await tx.$executeRaw`
        UPDATE deployments
        SET
          status = 'CLAIMED'::"DeploymentStatus",
          worker_id = ${params.workerId},
          lease_token = ${leaseToken},
          lease_expires_at = ((clock_timestamp() AT TIME ZONE 'UTC') + (${durationMs}::bigint * interval '1 millisecond'))::timestamp(3),
          claimed_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3),
          attempt_count = ${nextAttempt},
          updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
        WHERE id = ${target.id}::uuid
      `;

      await appendDeploymentEventInTx(tx, {
        projectId: target.project_id,
        deploymentId: target.id,
        type: 'DEPLOYMENT_CLAIMED',
        actorType: 'WORKER',
        workerId: params.workerId,
        dedupeKey: `claimed:${nextAttempt}`,
        message: `Claimed by worker ${params.workerId} (attempt ${nextAttempt}/${target.max_attempts})`,
        metadata: {
          attemptCount: nextAttempt,
          maxAttempts: target.max_attempts,
        },
      });

      const updated = await tx.deployment.findUniqueOrThrow({
        where: { id: target.id },
      });

      return { deployment: updated, leaseToken };
    });
  },

  async markRunningSafely(params: WorkerLeaseTransitionParams): Promise<MarkRunningResult> {
    const durationMs = normalizeLeaseDurationMs(params.leaseDurationMs);

    return prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<LockedWorkerDeploymentRow[]>`
        SELECT
          id,
          project_id,
          status,
          attempt_count,
          max_attempts,
          worker_id,
          lease_token,
          lease_expires_at,
          (lease_expires_at IS NULL OR lease_expires_at <= (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)) AS lease_expired,
          started_at,
          cancel_requested_at,
          cancelled_at
        FROM deployments
        WHERE id = ${params.deploymentId}::uuid
        FOR UPDATE
      `;

      const row = rows[0];
      if (!row) {
        return { ok: false, reason: 'NOT_FOUND' };
      }

      if (row.worker_id !== params.workerId || row.lease_token !== params.leaseToken) {
        return { ok: false, reason: 'LEASE_LOST' };
      }

      if (row.lease_expired) {
        return { ok: false, reason: 'LEASE_EXPIRED' };
      }

      if (row.status === 'CANCELLING' || row.cancel_requested_at !== null) {
        return { ok: false, reason: 'CANCEL_REQUESTED' };
      }

      if (row.status !== 'CLAIMED') {
        return { ok: false, reason: 'INVALID_STATUS' };
      }

      assertDeploymentTransition(row.status, 'RUNNING');

      await tx.$executeRaw`
        UPDATE deployments
        SET
          status = 'RUNNING'::"DeploymentStatus",
          started_at = COALESCE(started_at, (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)),
          lease_expires_at = ((clock_timestamp() AT TIME ZONE 'UTC') + (${durationMs}::bigint * interval '1 millisecond'))::timestamp(3),
          updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
        WHERE id = ${row.id}::uuid
      `;

      await appendDeploymentEventInTx(tx, {
        projectId: row.project_id,
        deploymentId: row.id,
        type: 'DEPLOYMENT_STARTED',
        actorType: 'WORKER',
        workerId: params.workerId,
        dedupeKey: `started:${row.attempt_count}`,
        message: `Execution runner started on worker ${params.workerId} (attempt ${row.attempt_count})`,
        metadata: {
          attemptCount: row.attempt_count,
        },
      });

      const updated = await tx.deployment.findUniqueOrThrow({
        where: { id: row.id },
      });

      return { ok: true, deployment: updated };
    });
  },

  async renewLeaseSafely(params: WorkerLeaseTransitionParams): Promise<RenewLeaseResult> {
    const durationMs = normalizeLeaseDurationMs(params.leaseDurationMs);

    return prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<LockedWorkerDeploymentRow[]>`
        SELECT
          id,
          project_id,
          status,
          attempt_count,
          max_attempts,
          worker_id,
          lease_token,
          lease_expires_at,
          (lease_expires_at IS NULL OR lease_expires_at <= (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)) AS lease_expired,
          started_at,
          cancel_requested_at,
          cancelled_at
        FROM deployments
        WHERE id = ${params.deploymentId}::uuid
        FOR UPDATE
      `;

      const row = rows[0];
      if (!row) {
        return {
          renewed: false,
          reason: 'NOT_FOUND',
          status: null,
          cancelRequested: false,
          leaseExpiresAt: null,
        };
      }

      if (row.worker_id !== params.workerId || row.lease_token !== params.leaseToken) {
        return {
          renewed: false,
          reason: 'LEASE_LOST',
          status: row.status,
          cancelRequested: row.status === 'CANCELLED' || row.status === 'CANCELLING',
          leaseExpiresAt: null,
        };
      }

      if (row.lease_expired) {
        return {
          renewed: false,
          reason: 'LEASE_EXPIRED',
          status: row.status,
          cancelRequested: row.status === 'CANCELLED' || row.status === 'CANCELLING',
          leaseExpiresAt: null,
        };
      }

      if (row.status !== 'CLAIMED' && row.status !== 'RUNNING' && row.status !== 'CANCELLING') {
        return {
          renewed: false,
          reason: 'NOT_ACTIVE',
          status: row.status,
          cancelRequested: row.status === 'CANCELLED',
          leaseExpiresAt: null,
        };
      }

      const renewedRows = await tx.$queryRaw<Array<{ lease_expires_at: Date }>>`
        UPDATE deployments
        SET
          lease_expires_at = ((clock_timestamp() AT TIME ZONE 'UTC') + (${durationMs}::bigint * interval '1 millisecond'))::timestamp(3),
          updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
        WHERE id = ${row.id}::uuid
        RETURNING lease_expires_at
      `;

      return {
        renewed: true,
        status: row.status,
        cancelRequested: row.status === 'CANCELLING' || row.cancel_requested_at !== null,
        leaseExpiresAt: renewedRows[0]!.lease_expires_at,
      };
    });
  },

  async completeWithLeaseSafely(
    params: CompleteDeploymentWithLeaseParams,
  ): Promise<CompleteDeploymentWithLeaseResult> {
    return prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<LockedWorkerDeploymentRow[]>`
        SELECT
          id,
          project_id,
          status,
          attempt_count,
          max_attempts,
          worker_id,
          lease_token,
          lease_expires_at,
          (lease_expires_at IS NULL OR lease_expires_at <= (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)) AS lease_expired,
          started_at,
          cancel_requested_at,
          cancelled_at
        FROM deployments
        WHERE id = ${params.deploymentId}::uuid
        FOR UPDATE
      `;

      const row = rows[0];
      if (!row) {
        return { applied: false, reason: 'NOT_FOUND' };
      }

      // Fencing check: stale/usurped worker can NEVER mutate or append authoritative events
      if (row.worker_id !== params.workerId || row.lease_token !== params.leaseToken) {
        return { applied: false, reason: 'LEASE_LOST' };
      }

      if (row.lease_expired) {
        return { applied: false, reason: 'LEASE_EXPIRED' };
      }

      // Deterministic cancellation win: CANCELLING / cancel_requested_at blocks SUCCEEDED
      if (
        row.status === 'CANCELLING' ||
        row.cancel_requested_at !== null ||
        params.result.outcome === 'CANCELLED'
      ) {
        assertDeploymentTransition(row.status, 'CANCELLED');
        const buildLogs = sanitizeOptionalBuildLogs(params.result.buildLogs);
        const buildLogsTruncated = params.result.buildLogsTruncated ?? false;
        const buildDurationMs = normalizeDurationMs(params.result.buildDurationMs);

        await tx.$executeRaw`
          UPDATE deployments
          SET
            status = 'CANCELLED'::"DeploymentStatus",
            cancelled_at = COALESCE(cancelled_at, (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)),
            finished_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3),
            build_logs = COALESCE(${buildLogs}, build_logs),
            build_logs_truncated = CASE WHEN ${buildLogs !== null} THEN ${buildLogsTruncated} ELSE build_logs_truncated END,
            build_duration_ms = COALESCE(${buildDurationMs}::int4, build_duration_ms),
            output_summary = NULL,
            worker_id = NULL,
            lease_token = NULL,
            lease_expires_at = NULL,
            updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          WHERE id = ${row.id}::uuid
        `;

        await appendDeploymentEventInTx(tx, {
          projectId: row.project_id,
          deploymentId: row.id,
          type: 'DEPLOYMENT_CANCELLED',
          actorType: 'WORKER',
          workerId: params.workerId,
          dedupeKey: 'cancelled',
          message:
            params.result.outcome === 'CANCELLED' && params.result.reason
              ? `Deployment cancelled: ${params.result.reason}`
              : 'Deployment execution stopped following cancellation request',
        });

        const updated = await tx.deployment.findUniqueOrThrow({
          where: { id: row.id },
        });

        return { applied: true, deployment: updated };
      }

      if (params.result.outcome === 'SUCCEEDED') {
        if (row.status !== 'RUNNING') {
          return { applied: false, reason: 'INVALID_STATUS' };
        }
        assertDeploymentTransition(row.status, 'SUCCEEDED');
        const buildLogs = sanitizeOptionalBuildLogs(params.result.buildLogs);
        const buildLogsTruncated = params.result.buildLogsTruncated ?? false;
        const buildDurationMs = normalizeDurationMs(params.result.buildDurationMs);
        const outputSummaryJson = params.result.outputSummary
          ? JSON.stringify(params.result.outputSummary)
          : null;

        let publishedArtifactId: string | null = null;
        if (params.result.artifact) {
          if (params.result.artifact.attemptCount !== row.attempt_count) {
            return { applied: false, reason: 'LEASE_LOST' };
          }
          const published = await publishUploadedArtifactInTx(tx, {
            artifactId: params.result.artifact.artifactId,
            deploymentId: row.id,
            projectId: row.project_id,
            attemptCount: row.attempt_count,
            retentionDays: params.result.artifact.retentionDays,
          });
          if (!published) {
            return { applied: false, reason: 'LEASE_LOST' };
          }
          publishedArtifactId = published.id;
        }

        await tx.$executeRaw`
          UPDATE deployments
          SET
            status = 'SUCCEEDED'::"DeploymentStatus",
            finished_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3),
            failure_code = NULL,
            failure_message = NULL,
            build_logs = ${buildLogs},
            build_logs_truncated = ${buildLogsTruncated},
            build_duration_ms = ${buildDurationMs}::int4,
            output_summary = ${outputSummaryJson}::jsonb,
            worker_id = NULL,
            lease_token = NULL,
            lease_expires_at = NULL,
            updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          WHERE id = ${row.id}::uuid
        `;

        if (publishedArtifactId && params.result.artifact) {
          await appendDeploymentEventInTx(tx, {
            projectId: row.project_id,
            deploymentId: row.id,
            type: 'DEPLOYMENT_ARTIFACT_UPLOADED',
            actorType: 'WORKER',
            workerId: params.workerId,
            dedupeKey: `artifact-uploaded:${row.attempt_count}:${publishedArtifactId}`,
            message: 'Verified and published deployment build artifact',
            metadata: {
              artifactId: publishedArtifactId,
              attemptCount: row.attempt_count,
              ...(params.result.outputSummary
                ? {
                    outputFileCount: params.result.outputSummary.fileCount,
                    outputTotalBytes: params.result.outputSummary.totalBytes,
                  }
                : {}),
            },
          });
        }

        await appendDeploymentEventInTx(tx, {
          projectId: row.project_id,
          deploymentId: row.id,
          type: 'DEPLOYMENT_SUCCEEDED',
          actorType: 'WORKER',
          workerId: params.workerId,
          dedupeKey: `finished:${row.attempt_count}:succeeded`,
          message: params.result.summary
            ? `Deployment finished: ${params.result.summary}`
            : 'Deployment execution finished cleanly',
          metadata: {
            attemptCount: row.attempt_count,
            ...(buildDurationMs !== null ? { buildDurationMs } : {}),
            ...(params.result.outputSummary
              ? {
                  outputFileCount: params.result.outputSummary.fileCount,
                  outputTotalBytes: params.result.outputSummary.totalBytes,
                }
              : {}),
            ...(buildLogsTruncated ? { buildLogsTruncated: true } : {}),
          },
        });

        const updated = await tx.deployment.findUniqueOrThrow({
          where: { id: row.id },
        });

        return { applied: true, deployment: updated };
      }

      // Outcome is FAILED
      if (row.status !== 'CLAIMED' && row.status !== 'RUNNING') {
        return { applied: false, reason: 'INVALID_STATUS' };
      }

      const failureCode = sanitizeFailureCode(params.result.failureCode);
      const failureMessage = sanitizeFailureMessage(params.result.failureMessage);
      const buildLogs = sanitizeOptionalBuildLogs(params.result.buildLogs);
      const buildLogsTruncated = params.result.buildLogsTruncated ?? false;
      const buildDurationMs = normalizeDurationMs(params.result.buildDurationMs);

      if (params.result.retryable && row.attempt_count < row.max_attempts) {
        assertDeploymentTransition(row.status, 'QUEUED');

        await tx.$executeRaw`
          UPDATE deployments
          SET
            status = 'QUEUED'::"DeploymentStatus",
            failure_code = ${failureCode},
            failure_message = ${failureMessage},
            build_logs = ${buildLogs},
            build_logs_truncated = ${buildLogsTruncated},
            build_duration_ms = ${buildDurationMs}::int4,
            output_summary = NULL,
            worker_id = NULL,
            lease_token = NULL,
            lease_expires_at = NULL,
            updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          WHERE id = ${row.id}::uuid
        `;

        await appendDeploymentEventInTx(tx, {
          projectId: row.project_id,
          deploymentId: row.id,
          type: 'DEPLOYMENT_RETRY_SCHEDULED',
          actorType: 'WORKER',
          workerId: params.workerId,
          dedupeKey: `retry-scheduled:${row.attempt_count}`,
          message: `Execution attempt ${row.attempt_count} failed (${failureCode}); re-queued for retry`,
          metadata: {
            attemptCount: row.attempt_count,
            maxAttempts: row.max_attempts,
            failureCode,
            ...(buildDurationMs !== null ? { buildDurationMs } : {}),
          },
        });

        const updated = await tx.deployment.findUniqueOrThrow({
          where: { id: row.id },
        });

        return { applied: true, deployment: updated };
      }

      assertDeploymentTransition(row.status, 'FAILED');

      await tx.$executeRaw`
        UPDATE deployments
        SET
          status = 'FAILED'::"DeploymentStatus",
          finished_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3),
          failure_code = ${failureCode},
          failure_message = ${failureMessage},
          build_logs = ${buildLogs},
          build_logs_truncated = ${buildLogsTruncated},
          build_duration_ms = ${buildDurationMs}::int4,
          output_summary = NULL,
          worker_id = NULL,
          lease_token = NULL,
          lease_expires_at = NULL,
          updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
        WHERE id = ${row.id}::uuid
      `;

      await appendDeploymentEventInTx(tx, {
        projectId: row.project_id,
        deploymentId: row.id,
        type: 'DEPLOYMENT_FAILED',
        actorType: 'WORKER',
        workerId: params.workerId,
        dedupeKey: `finished:${row.attempt_count}:failed`,
        message: `Deployment failed (${failureCode})`,
        metadata: {
          attemptCount: row.attempt_count,
          maxAttempts: row.max_attempts,
          failureCode,
          ...(buildDurationMs !== null ? { buildDurationMs } : {}),
          ...(buildLogsTruncated ? { buildLogsTruncated: true } : {}),
        },
      });

      const updated = await tx.deployment.findUniqueOrThrow({
        where: { id: row.id },
      });

      return { applied: true, deployment: updated };
    });
  },
};

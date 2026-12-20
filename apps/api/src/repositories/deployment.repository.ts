import crypto from 'node:crypto';
import {
  type Deployment,
  type DeploymentEnvironmentVariable,
  type DeploymentEvent,
  type DeploymentEventActorType,
  type DeploymentEventType,
  type DeploymentFramework,
  type DeploymentPackageManager,
  type DeploymentRuntime,
  type DeploymentStatus,
  type GitHubInstallationStatus,
  Prisma,
  type ProjectEnvironmentType,
  type ProjectGitHubRepositorySyncStatus,
} from '@prisma/client';
import { redactGitHubSecrets } from '../integrations/github/github.errors.js';
import { ConflictError, NotFoundError } from '../utils/errors.js';
import {
  secretEncryptionService,
  type SecretEncryptionProvider,
} from '../utils/secretEncryption.js';
import { prisma } from './prisma.js';
import { lockActiveProjectAndAssertPermission } from './projectGitHubInstallation.repository.js';

export const ALLOWED_DEPLOYMENT_TRANSITIONS: Readonly<
  Record<DeploymentStatus, readonly DeploymentStatus[]>
> = Object.freeze({
  QUEUED: Object.freeze(['CLAIMED', 'CANCELLED'] as const),
  CLAIMED: Object.freeze(['RUNNING', 'QUEUED', 'CANCELLING', 'FAILED', 'CANCELLED'] as const),
  RUNNING: Object.freeze(['SUCCEEDED', 'FAILED', 'QUEUED', 'CANCELLING', 'CANCELLED'] as const),
  CANCELLING: Object.freeze(['CANCELLED'] as const),
  SUCCEEDED: Object.freeze([] as const),
  FAILED: Object.freeze([] as const),
  CANCELLED: Object.freeze([] as const),
});

export function canTransitionDeploymentStatus(
  from: DeploymentStatus,
  to: DeploymentStatus,
): boolean {
  const allowed = ALLOWED_DEPLOYMENT_TRANSITIONS[from];
  return allowed.includes(to);
}

export function assertDeploymentTransition(
  from: DeploymentStatus,
  to: DeploymentStatus,
): void {
  if (!canTransitionDeploymentStatus(from, to)) {
    throw new ConflictError(
      `Deployment cannot transition from '${from}' to '${to}'`,
      'INVALID_DEPLOYMENT_TRANSITION',
    );
  }
}

export interface DeploymentActorSummary {
  readonly id: string;
  readonly name: string;
  readonly email: string;
}

export interface DeploymentWithActors extends Deployment {
  createdByUser: DeploymentActorSummary;
  cancelledByUser: DeploymentActorSummary | null;
}

export interface DeploymentCreationContext {
  readonly environment: {
    readonly id: string;
    readonly type: ProjectEnvironmentType;
    readonly name: string;
    readonly slug: string;
    readonly branch: string | null;
    readonly deploymentConfigOverrides: Prisma.JsonValue;
  } | null;
  readonly link: {
    readonly linkId: string;
    readonly installationDbId: string;
    readonly githubInstallationId: bigint;
    readonly connectedByUserId: string;
    readonly status: GitHubInstallationStatus;
  } | null;
  readonly selectedRepository: {
    readonly id: string;
    readonly githubRepositoryId: bigint;
    readonly syncStatus: ProjectGitHubRepositorySyncStatus;
    readonly disabled: boolean;
    readonly archived: boolean;
  } | null;
  readonly existingByIdempotencyKey: DeploymentWithActors | null;
}

export interface CreateDeploymentSafelyParams {
  readonly projectId: string;
  readonly actorUserId: string;
  readonly environmentId: string;
  readonly expectedLinkId: string;
  readonly expectedInstallationDbId: string;
  readonly expectedGithubInstallationId: bigint;
  readonly expectedConnectedByUserId: string;
  readonly expectedSelectedRepoRowId: string;
  readonly expectedGithubRepositoryId: bigint;
  readonly idempotencyKey: string | null;
  readonly requestFingerprint: string | null;
  readonly encryptionProvider?: SecretEncryptionProvider;
  readonly source: {
    readonly repositoryOwner: string;
    readonly repositoryName: string;
    readonly repositoryFullName: string;
    readonly repositoryHtmlUrl: string;
    readonly repositoryIsPrivate: boolean;
    readonly repositoryDefaultBranch: string;
    readonly gitRef: string;
    readonly commitSha: string;
    readonly commitMessage: string | null;
  };
}

export interface CreateDeploymentResult {
  readonly deployment: DeploymentWithActors;
  readonly replayed: boolean;
}

export interface CancelDeploymentSafelyParams {
  readonly projectId: string;
  readonly deploymentId: string;
  readonly actorUserId: string;
  readonly reason?: string;
}

export interface CancelDeploymentResult {
  readonly deployment: DeploymentWithActors;
  readonly alreadyCancelled: boolean;
}

export interface ListProjectDeploymentsParams {
  readonly projectId: string;
  readonly page: number;
  readonly limit: number;
  readonly environmentId?: string;
  readonly status?: DeploymentStatus;
}

export interface PaginatedDeploymentRecords {
  readonly items: DeploymentWithActors[];
  readonly total: number;
}

export interface ListDeploymentEventsParams {
  readonly projectId: string;
  readonly deploymentId: string;
  readonly page: number;
  readonly limit: number;
}

export interface PaginatedDeploymentEventRecords {
  readonly items: DeploymentEvent[];
  readonly total: number;
}

export interface AppendDeploymentEventParams {
  readonly projectId: string;
  readonly deploymentId: string;
  readonly type: DeploymentEventType;
  readonly actorType: DeploymentEventActorType;
  readonly actorUserId?: string | null;
  readonly workerId?: string | null;
  readonly dedupeKey?: string | null;
  readonly message: string;
  readonly metadata?: Record<string, string | number | boolean | null>;
}

const RESERVED_METADATA_KEY_PATTERN =
  /(?:token|secret|password|key|value|env|authorization|cookie)/i;

function sanitizeEventMetadata(
  raw?: Record<string, string | number | boolean | null>,
): Record<string, string | number | boolean | null> {
  if (!raw) {
    return {};
  }
  const clean: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (RESERVED_METADATA_KEY_PATTERN.test(k)) {
      continue;
    }
    if (typeof v === 'string') {
      clean[k] = redactGitHubSecrets(v).slice(0, 240);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      clean[k] = v;
    }
  }
  return clean;
}

/**
 * Appends an ordered, deduplicated execution event while caller holds the row lock on `deployments`.
 */
export async function appendDeploymentEventInTx(
  tx: Prisma.TransactionClient,
  params: AppendDeploymentEventParams,
): Promise<DeploymentEvent> {
  if (params.dedupeKey) {
    const existing = await tx.deploymentEvent.findUnique({
      where: {
        deploymentId_dedupeKey: {
          deploymentId: params.deploymentId,
          dedupeKey: params.dedupeKey,
        },
      },
    });
    if (existing) {
      return existing;
    }
  }

  const seqRows = await tx.$queryRaw<Array<{ next_seq: number }>>`
    SELECT COALESCE(MAX(sequence), 0)::int + 1 AS next_seq
    FROM deployment_events
    WHERE deployment_id = ${params.deploymentId}::uuid
  `;
  const nextSeq = seqRows[0]?.next_seq ?? 1;

  return tx.deploymentEvent.create({
    data: {
      projectId: params.projectId,
      deploymentId: params.deploymentId,
      sequence: nextSeq,
      dedupeKey: params.dedupeKey ?? null,
      type: params.type,
      actorType: params.actorType,
      actorUserId: params.actorUserId ?? null,
      workerId: params.workerId ?? null,
      message: redactGitHubSecrets(params.message).slice(0, 300),
      metadata: sanitizeEventMetadata(params.metadata),
    },
  });
}

export interface DeploymentRepository {
  findCreationContext(
    projectId: string,
    environmentId: string,
    idempotencyKey?: string | null,
  ): Promise<DeploymentCreationContext>;
  findEnvironmentExists(projectId: string, environmentId: string): Promise<boolean>;
  createDeploymentSafely(params: CreateDeploymentSafelyParams): Promise<CreateDeploymentResult>;
  listByProjectId(params: ListProjectDeploymentsParams): Promise<PaginatedDeploymentRecords>;
  findByIdAndProjectId(
    projectId: string,
    deploymentId: string,
  ): Promise<DeploymentWithActors | null>;
  findVariableSnapshotsByDeploymentId(
    projectId: string,
    deploymentId: string,
  ): Promise<DeploymentEnvironmentVariable[]>;
  listEventsByDeploymentId(
    params: ListDeploymentEventsParams,
  ): Promise<PaginatedDeploymentEventRecords>;
  cancelDeploymentSafely(params: CancelDeploymentSafelyParams): Promise<CancelDeploymentResult>;
}

const ACTOR_INCLUDE = {
  createdByUser: {
    select: { id: true, name: true, email: true },
  },
  cancelledByUser: {
    select: { id: true, name: true, email: true },
  },
} as const;

interface LockedEnvironmentRow {
  id: string;
  type: ProjectEnvironmentType;
  name: string;
  slug: string;
  deployment_config_overrides: Prisma.JsonValue;
}

interface LockedInstallationRow {
  id: string;
  github_installation_id: bigint;
  connected_by_user_id: string;
  status: GitHubInstallationStatus;
}

interface LockedSelectedRepoRow {
  id: string;
  github_repository_id: bigint;
  sync_status: ProjectGitHubRepositorySyncStatus;
}

interface LockedDeploymentRow {
  id: string;
  status: DeploymentStatus;
  has_live_active_lease: boolean;
}

interface LockedEnvironmentVariableRow {
  id: string;
  key: string;
  is_secret: boolean;
  encrypted_value: string;
  encryption_key_id: string;
}

function isIdempotencyUniqueError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }
  const target = error.meta?.target;
  if (Array.isArray(target)) {
    return target.some((col) => String(col).includes('idempotency_key'));
  }
  if (typeof target === 'string') {
    return target.includes('idempotency_key');
  }
  return true;
}

function buildConfigDefaults() {
  return {
    framework: 'NONE' as DeploymentFramework,
    runtime: 'CUSTOM' as DeploymentRuntime,
    runtimeVersion: null as string | null,
    packageManager: null as DeploymentPackageManager | null,
    installCommand: null as string | null,
    buildCommand: null as string | null,
    startCommand: null as string | null,
    rootDirectory: '.',
    outputDirectory: null as string | null,
    buildMetadata: {} as Prisma.InputJsonValue,
  };
}

export const deploymentRepository: DeploymentRepository = {
  async findCreationContext(
    projectId: string,
    environmentId: string,
    idempotencyKey?: string | null,
  ): Promise<DeploymentCreationContext> {
    const [environment, link, selectedRepository, existingByIdempotencyKey] = await Promise.all([
      prisma.projectEnvironment.findFirst({
        where: { id: environmentId, projectId },
        select: {
          id: true,
          type: true,
          name: true,
          slug: true,
          branch: true,
          deploymentConfigOverrides: true,
        },
      }),
      prisma.projectGitHubInstallation.findUnique({
        where: { projectId },
        include: { githubInstallation: true },
      }),
      prisma.projectGitHubRepository.findUnique({
        where: { projectId },
        select: {
          id: true,
          githubRepositoryId: true,
          syncStatus: true,
          disabled: true,
          archived: true,
        },
      }),
      idempotencyKey
        ? prisma.deployment.findUnique({
            where: {
              projectId_idempotencyKey: {
                projectId,
                idempotencyKey,
              },
            },
            include: ACTOR_INCLUDE,
          })
        : Promise.resolve(null),
    ]);

    return {
      environment,
      link: link
        ? {
            linkId: link.id,
            installationDbId: link.githubInstallationId,
            githubInstallationId: link.githubInstallation.githubInstallationId,
            connectedByUserId: link.githubInstallation.connectedByUserId,
            status: link.githubInstallation.status,
          }
        : null,
      selectedRepository,
      existingByIdempotencyKey,
    };
  },

  async findEnvironmentExists(projectId: string, environmentId: string): Promise<boolean> {
    const row = await prisma.projectEnvironment.findFirst({
      where: { id: environmentId, projectId },
      select: { id: true },
    });
    return row !== null;
  },

  async createDeploymentSafely(
    params: CreateDeploymentSafelyParams,
  ): Promise<CreateDeploymentResult> {
    try {
      return await prisma.$transaction(async (tx) => {
        // 1. Lock active project first (canonical lock root) and re-check RBAC
        await lockActiveProjectAndAssertPermission(
          tx,
          params.projectId,
          params.actorUserId,
          'deployment:manage',
        );

        // 2. Serialize duplicate idempotency submissions cleanly under the project row lock
        if (params.idempotencyKey) {
          const existing = await tx.deployment.findUnique({
            where: {
              projectId_idempotencyKey: {
                projectId: params.projectId,
                idempotencyKey: params.idempotencyKey,
              },
            },
            include: ACTOR_INCLUDE,
          });
          if (existing) {
            if (existing.requestFingerprint !== params.requestFingerprint) {
              throw new ConflictError(
                'Idempotency key has already been used with a different deployment configuration',
                'IDEMPOTENCY_KEY_CONFLICT',
              );
            }
            return { deployment: existing, replayed: true };
          }
        }

        // 3. Lock environment row to prevent concurrent environment deletion/mutation skew
        const envRows = await tx.$queryRaw<LockedEnvironmentRow[]>`
          SELECT id, type, name, slug, deployment_config_overrides
          FROM project_environments
          WHERE id = ${params.environmentId}::uuid
            AND project_id = ${params.projectId}::uuid
          FOR UPDATE
        `;
        const lockedEnv = envRows[0];
        if (!lockedEnv) {
          throw new NotFoundError('Environment not found', 'ENVIRONMENT_NOT_FOUND');
        }

        // 4. Read link before locking github_installations to match existing lock order
        const currentLink = await tx.projectGitHubInstallation.findUnique({
          where: { projectId: params.projectId },
          select: { id: true, githubInstallationId: true },
        });
        if (!currentLink) {
          throw new ConflictError(
            'Project must have a linked GitHub installation before creating a deployment',
            'PROJECT_GITHUB_INSTALLATION_NOT_LINKED',
          );
        }
        if (
          currentLink.id !== params.expectedLinkId ||
          currentLink.githubInstallationId !== params.expectedInstallationDbId
        ) {
          throw new ConflictError(
            'Project GitHub installation changed during deployment creation; please retry',
            'PROJECT_GITHUB_INSTALLATION_CHANGED',
          );
        }

        // 5. Lock GitHub installation and verify active status & owner binding
        const installationRows = await tx.$queryRaw<LockedInstallationRow[]>`
          SELECT id, github_installation_id, connected_by_user_id, status
          FROM github_installations
          WHERE id = ${params.expectedInstallationDbId}::uuid
          FOR UPDATE
        `;
        const installation = installationRows[0];
        if (
          !installation ||
          installation.connected_by_user_id !== params.expectedConnectedByUserId ||
          installation.github_installation_id !== params.expectedGithubInstallationId
        ) {
          throw new ConflictError(
            'Linked GitHub installation ownership or identity changed during deployment creation',
            'PROJECT_GITHUB_INSTALLATION_CHANGED',
          );
        }
        if (installation.status !== 'ACTIVE') {
          throw new ConflictError(
            'Linked GitHub installation is not active and cannot create deployments',
            'GITHUB_INSTALLATION_NOT_ACTIVE',
          );
        }

        // 6. Lock link row after installation lock
        const lockedLinkRows = await tx.$queryRaw<Array<{ id: string; github_installation_id: string }>>`
          SELECT id, github_installation_id
          FROM project_github_installations
          WHERE project_id = ${params.projectId}::uuid
          FOR UPDATE
        `;
        const lockedLink = lockedLinkRows[0];
        if (
          !lockedLink ||
          lockedLink.id !== params.expectedLinkId ||
          lockedLink.github_installation_id !== params.expectedInstallationDbId
        ) {
          throw new ConflictError(
            'Project GitHub installation changed during deployment creation; please retry',
            'PROJECT_GITHUB_INSTALLATION_CHANGED',
          );
        }

        // 7. Lock selected repository row and ensure repository identity & deployability are unchanged
        const repoRows = await tx.$queryRaw<LockedSelectedRepoRow[]>`
          SELECT id, github_repository_id, sync_status
          FROM project_github_repositories
          WHERE project_id = ${params.projectId}::uuid
          FOR UPDATE
        `;
        const lockedRepo = repoRows[0];
        if (!lockedRepo) {
          throw new ConflictError(
            'Selected GitHub repository was removed during deployment creation',
            'PROJECT_GITHUB_REPOSITORY_NOT_SELECTED',
          );
        }
        if (
          lockedRepo.id !== params.expectedSelectedRepoRowId ||
          lockedRepo.github_repository_id !== params.expectedGithubRepositoryId
        ) {
          throw new ConflictError(
            'Project selected GitHub repository changed during deployment creation; please retry',
            'PROJECT_GITHUB_REPOSITORY_CHANGED',
          );
        }
        if (lockedRepo.sync_status !== 'ACTIVE') {
          throw new ConflictError(
            `Selected repository status '${lockedRepo.sync_status}' is not eligible for deployment`,
            'GITHUB_REPOSITORY_NOT_DEPLOYABLE',
          );
        }

        // 8. Lock environment variables and capture immutable deployment-AAD encrypted snapshots
        const lockedVariables = await tx.$queryRaw<LockedEnvironmentVariableRow[]>`
          SELECT id, key, is_secret, encrypted_value, encryption_key_id
          FROM project_environment_variables
          WHERE environment_id = ${params.environmentId}::uuid
            AND project_id = ${params.projectId}::uuid
          ORDER BY id ASC
          FOR UPDATE
        `;

        const deploymentId = crypto.randomUUID();
        const encryption = params.encryptionProvider ?? secretEncryptionService;

        const preparedVariables = lockedVariables.map((variable) => {
          const plaintext = encryption.decrypt(
            {
              encryptedValue: variable.encrypted_value,
              encryptionKeyId: variable.encryption_key_id,
            },
            {
              kind: 'env-var',
              projectId: params.projectId,
              environmentId: params.environmentId,
              key: variable.key,
            },
          );

          const reencrypted = encryption.encrypt(plaintext, {
            kind: 'deployment-env-var',
            projectId: params.projectId,
            deploymentId,
            key: variable.key,
          });

          return {
            projectId: params.projectId,
            deploymentId,
            key: variable.key,
            isSecret: variable.is_secret,
            encryptedValue: reencrypted.encryptedValue,
            encryptionKeyId: reencrypted.encryptionKeyId,
          };
        });

        // 9. Capture immutable deployment configuration snapshot inside the transaction
        const config = await tx.projectDeploymentConfig.findUnique({
          where: { projectId: params.projectId },
        });
        const configDefaults = buildConfigDefaults();

        const created = await tx.deployment.create({
          data: {
            id: deploymentId,
            projectId: params.projectId,
            environmentId: lockedEnv.id,
            environmentType: lockedEnv.type,
            environmentName: lockedEnv.name,
            environmentSlug: lockedEnv.slug,
            projectGitHubRepositoryId: lockedRepo.id,
            githubInstallationId: installation.github_installation_id,
            githubRepositoryId: lockedRepo.github_repository_id,
            repositoryOwner: params.source.repositoryOwner,
            repositoryName: params.source.repositoryName,
            repositoryFullName: params.source.repositoryFullName,
            repositoryHtmlUrl: params.source.repositoryHtmlUrl,
            repositoryIsPrivate: params.source.repositoryIsPrivate,
            repositoryDefaultBranch: params.source.repositoryDefaultBranch,
            gitRef: params.source.gitRef,
            commitSha: params.source.commitSha,
            commitMessage: params.source.commitMessage,
            status: 'QUEUED',
            framework: config?.framework ?? configDefaults.framework,
            runtime: config?.runtime ?? configDefaults.runtime,
            runtimeVersion: config?.runtimeVersion ?? configDefaults.runtimeVersion,
            packageManager: config?.packageManager ?? configDefaults.packageManager,
            installCommand: config?.installCommand ?? configDefaults.installCommand,
            buildCommand: config?.buildCommand ?? configDefaults.buildCommand,
            startCommand: config?.startCommand ?? configDefaults.startCommand,
            rootDirectory: config?.rootDirectory ?? configDefaults.rootDirectory,
            outputDirectory: config?.outputDirectory ?? configDefaults.outputDirectory,
            buildMetadata: config?.buildMetadata ?? configDefaults.buildMetadata,
            environmentConfigOverrides: lockedEnv.deployment_config_overrides ?? {},
            idempotencyKey: params.idempotencyKey,
            requestFingerprint: params.requestFingerprint,
            createdByUserId: params.actorUserId,
          },
          include: ACTOR_INCLUDE,
        });

        if (preparedVariables.length > 0) {
          await tx.deploymentEnvironmentVariable.createMany({
            data: preparedVariables,
          });
        }

        await appendDeploymentEventInTx(tx, {
          projectId: params.projectId,
          deploymentId,
          type: 'DEPLOYMENT_QUEUED',
          actorType: 'USER',
          actorUserId: params.actorUserId,
          dedupeKey: 'queued',
          message: `Deployment queued for ${lockedEnv.name} (${params.source.gitRef})`,
          metadata: {
            environmentSlug: lockedEnv.slug,
            gitRef: params.source.gitRef,
            commitSha: params.source.commitSha,
          },
        });

        return { deployment: created, replayed: false };
      });
    } catch (error) {
      if (params.idempotencyKey && isIdempotencyUniqueError(error)) {
        const existing = await prisma.deployment.findUnique({
          where: {
            projectId_idempotencyKey: {
              projectId: params.projectId,
              idempotencyKey: params.idempotencyKey,
            },
          },
          include: ACTOR_INCLUDE,
        });
        if (existing) {
          if (existing.requestFingerprint !== params.requestFingerprint) {
            throw new ConflictError(
              'Idempotency key has already been used with a different deployment configuration',
              'IDEMPOTENCY_KEY_CONFLICT',
            );
          }
          return { deployment: existing, replayed: true };
        }
      }
      throw error;
    }
  },

  async listByProjectId(params: ListProjectDeploymentsParams): Promise<PaginatedDeploymentRecords> {
    const where: Prisma.DeploymentWhereInput = {
      projectId: params.projectId,
      ...(params.environmentId ? { environmentId: params.environmentId } : {}),
      ...(params.status ? { status: params.status } : {}),
    };

    const skip = (params.page - 1) * params.limit;
    const [total, items] = await Promise.all([
      prisma.deployment.count({ where }),
      prisma.deployment.findMany({
        where,
        include: ACTOR_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: params.limit,
      }),
    ]);

    return { items, total };
  },

  async findByIdAndProjectId(
    projectId: string,
    deploymentId: string,
  ): Promise<DeploymentWithActors | null> {
    return prisma.deployment.findFirst({
      where: {
        id: deploymentId,
        projectId,
      },
      include: ACTOR_INCLUDE,
    });
  },

  async findVariableSnapshotsByDeploymentId(
    projectId: string,
    deploymentId: string,
  ): Promise<DeploymentEnvironmentVariable[]> {
    return prisma.deploymentEnvironmentVariable.findMany({
      where: {
        deploymentId,
        projectId,
      },
      orderBy: [{ key: 'asc' }, { id: 'asc' }],
    });
  },

  async listEventsByDeploymentId(
    params: ListDeploymentEventsParams,
  ): Promise<PaginatedDeploymentEventRecords> {
    const where: Prisma.DeploymentEventWhereInput = {
      deploymentId: params.deploymentId,
      projectId: params.projectId,
    };

    const skip = (params.page - 1) * params.limit;
    const [total, items] = await Promise.all([
      prisma.deploymentEvent.count({ where }),
      prisma.deploymentEvent.findMany({
        where,
        orderBy: [{ sequence: 'asc' }, { id: 'asc' }],
        skip,
        take: params.limit,
      }),
    ]);

    return { items, total };
  },

  async cancelDeploymentSafely(params: CancelDeploymentSafelyParams): Promise<CancelDeploymentResult> {
    return prisma.$transaction(async (tx) => {
      await lockActiveProjectAndAssertPermission(
        tx,
        params.projectId,
        params.actorUserId,
        'deployment:manage',
      );

      const lockedRows = await tx.$queryRaw<LockedDeploymentRow[]>`
        SELECT
          id,
          status,
          (
            status IN ('CLAIMED', 'RUNNING')
            AND (
              lease_expires_at IS NULL
              OR lease_expires_at > (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
            )
          ) AS has_live_active_lease
        FROM deployments
        WHERE id = ${params.deploymentId}::uuid
          AND project_id = ${params.projectId}::uuid
        FOR UPDATE
      `;

      const locked = lockedRows[0];
      if (!locked) {
        throw new NotFoundError('Deployment not found', 'DEPLOYMENT_NOT_FOUND');
      }

      if (locked.status === 'CANCELLED') {
        const current = await tx.deployment.findUniqueOrThrow({
          where: { id: locked.id },
          include: ACTOR_INCLUDE,
        });
        return { deployment: current, alreadyCancelled: true };
      }

      if (locked.status === 'CANCELLING') {
        const current = await tx.deployment.findUniqueOrThrow({
          where: { id: locked.id },
          include: ACTOR_INCLUDE,
        });
        return { deployment: current, alreadyCancelled: false };
      }

      if (locked.has_live_active_lease) {
        assertDeploymentTransition(locked.status, 'CANCELLING');

        await tx.$executeRaw`
          UPDATE deployments
          SET
            status = 'CANCELLING'::"DeploymentStatus",
            cancel_requested_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3),
            cancelled_by_user_id = ${params.actorUserId}::uuid,
            status_reason = ${params.reason ?? null},
            updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          WHERE id = ${locked.id}::uuid
        `;

        await appendDeploymentEventInTx(tx, {
          projectId: params.projectId,
          deploymentId: locked.id,
          type: 'DEPLOYMENT_CANCELLATION_REQUESTED',
          actorType: 'USER',
          actorUserId: params.actorUserId,
          dedupeKey: 'cancel-requested',
          message: params.reason
            ? `Cancellation requested by user: ${params.reason}`
            : 'Cancellation requested for in-flight deployment',
        });

        const updated = await tx.deployment.findUniqueOrThrow({
          where: { id: locked.id },
          include: ACTOR_INCLUDE,
        });

        return { deployment: updated, alreadyCancelled: false };
      }

      assertDeploymentTransition(locked.status, 'CANCELLED');

      await tx.$executeRaw`
        UPDATE deployments
        SET
          status = 'CANCELLED'::"DeploymentStatus",
          cancelled_by_user_id = ${params.actorUserId}::uuid,
          cancelled_at = COALESCE(cancelled_at, (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)),
          finished_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3),
          status_reason = ${params.reason ?? null},
          worker_id = NULL,
          lease_token = NULL,
          lease_expires_at = NULL,
          updated_at = (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
        WHERE id = ${locked.id}::uuid
      `;

      await appendDeploymentEventInTx(tx, {
        projectId: params.projectId,
        deploymentId: locked.id,
        type: 'DEPLOYMENT_CANCELLED',
        actorType: 'USER',
        actorUserId: params.actorUserId,
        dedupeKey: 'cancelled',
        message: params.reason
          ? `Deployment cancelled: ${params.reason}`
          : 'Deployment cancelled by user',
      });

      const updated = await tx.deployment.findUniqueOrThrow({
        where: { id: locked.id },
        include: ACTOR_INCLUDE,
      });

      return { deployment: updated, alreadyCancelled: false };
    });
  },
};

import crypto from 'node:crypto';
import {
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type AuthResponse,
  type DeploymentDTO,
  deploymentDtoSchema,
  type PaginatedDeploymentEventsResponse,
  type ProjectDetailDTO,
  type ProjectEnvironmentDTO,
  type ProjectRole,
} from '@shipit/shared';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { parseSecretEncryptionEnv } from '../src/config/env.js';
import { logger } from '../src/config/logger.js';
import {
  createGitHubIntegration,
  FetchGitHubApiClient,
  InMemoryOAuthStateStore,
  parseGitHubEnv,
} from '../src/integrations/github/index.js';
import {
  ALLOWED_DEPLOYMENT_TRANSITIONS,
  assertDeploymentTransition,
  canTransitionDeploymentStatus,
  deploymentRepository,
} from '../src/repositories/deployment.repository.js';
import { deploymentWorkerRepository } from '../src/repositories/deploymentWorker.repository.js';
import { gitHubInstallationRepository } from '../src/repositories/githubInstallation.repository.js';
import { prisma } from '../src/repositories/prisma.js';
import { createDeploymentService } from '../src/services/deployment.service.js';
import { createProjectDeploymentService } from '../src/services/projectDeployment.service.js';
import { createSecretEncryptionService } from '../src/utils/secretEncryption.js';
import {
  type DeploymentExecutionContext,
  type DeploymentExecutor,
  unconfiguredDeploymentExecutor,
} from '../src/workers/deploymentExecutor.js';
import { createDeploymentWorker } from '../src/workers/deploymentWorker.js';

const TEST_APP_ID = '552211';
const TEST_WEBHOOK_SECRET = 'worker-orch-webhook-secret-12345';
const TEST_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');

function generateTestKeyPair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
}

function createUniqueBigIntId(): bigint {
  const base = 9007199254740993n;
  const offset = BigInt(crypto.randomInt(10, 1_000_000_000));
  return base + offset;
}

async function expireDeploymentLeaseInDb(deploymentId: string, secondsAgo = 10): Promise<void> {
  await prisma.$executeRaw`
    UPDATE deployments
    SET lease_expires_at = ((clock_timestamp() AT TIME ZONE 'UTC') - (${secondsAgo}::bigint * interval '1 second'))::timestamp(3)
    WHERE id = ${deploymentId}::uuid
  `;
}

async function withSkewedHostClock<T>(offsetMs: number, fn: () => Promise<T>): Promise<T> {
  const RealDate = globalThis.Date;
  const realNow = RealDate.now.bind(RealDate);

  class SkewedDate extends RealDate {
    constructor(...args: ConstructorParameters<DateConstructor> | []) {
      if (args.length === 0) {
        super(realNow() + offsetMs);
      } else {
        super(...args);
      }
    }

    static override now(): number {
      return realNow() + offsetMs;
    }
  }

  globalThis.Date = SkewedDate as unknown as DateConstructor;
  try {
    return await fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

describe('Phase 2.3.3.1 — Durable Worker Orchestration', () => {
  const keyPair = generateTestKeyPair();
  const githubEnv = parseGitHubEnv({
    GITHUB_APP_ID: TEST_APP_ID,
    GITHUB_APP_CLIENT_ID: 'Iv1.workerorch552211',
    GITHUB_APP_CLIENT_SECRET: 'worker-orch-client-secret-do-not-leak',
    GITHUB_APP_PRIVATE_KEY: keyPair.privateKey,
    GITHUB_APP_NAME: 'shipit-worker-orch-test-app',
    GITHUB_APP_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
  });

  const encryptionService = createSecretEncryptionService(
    parseSecretEncryptionEnv({
      ENV_VAR_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      ENV_VAR_ENCRYPTION_KEY_ID: 'k1',
    }),
  );
  const projectConfigService = createProjectDeploymentService({
    encryptionProvider: encryptionService,
  });

  const fetchFn = vi.fn<typeof fetch>((input) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsedUrl = new URL(rawUrl);

    if (parsedUrl.pathname.endsWith('/access_tokens')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            token: 'ghs_workerOrchSecretToken999',
            expires_at: '2026-12-21T12:00:00Z',
            permissions: { contents: 'read', metadata: 'read' },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        ),
      );
    }

    if (parsedUrl.pathname.endsWith('/installation/repositories')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            total_count: 1,
            repositories: [
              {
                id: '9007199254745555',
                node_id: 'R_worker_repo',
                name: 'worker-app',
                full_name: 'shipit-org/worker-app',
                owner: {
                  id: '9007199254740998',
                  login: 'shipit-org',
                  type: 'Organization',
                },
                description: 'Worker orchestration test repo',
                private: true,
                default_branch: 'main',
                html_url: 'https://github.com/shipit-org/worker-app',
                archived: false,
                disabled: false,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    }

    if (parsedUrl.pathname.includes('/commits/')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            sha: '11223344556677889900aabbccddeeff11223344',
            commit: { message: 'feat: worker orchestration snapshot' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    }

    return Promise.resolve(new Response(JSON.stringify({ message: 'Not found' }), { status: 404 }));
  });

  const integration = createGitHubIntegration(githubEnv, {
    stateStore: new InMemoryOAuthStateStore(false),
    apiClient: new FetchGitHubApiClient({ fetchFn }),
  });

  const deploymentService = createDeploymentService({
    sourceResolver: integration.sourceResolutionService,
    encryptionProvider: encryptionService,
  });

  const app = createApp({
    gitHubInstallationService: integration.installationService,
    gitHubWebhookService: integration.webhookService,
    gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
    gitHubSourceResolutionService: integration.sourceResolutionService,
    projectDeploymentService: projectConfigService,
    deploymentService,
  });

  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdInstallationIds: bigint[] = [];

  async function registerUser(prefix: string) {
    const email = `${prefix}-${crypto.randomUUID()}@worker.shipit.local`;
    const res = await request(app).post('/api/v1/auth/register').send({
      name: `Worker ${prefix}`,
      email,
      password: 'WorkerPassword123',
    });
    expect(res.status).toBe(201);
    const body = res.body as ApiSuccessResponse<AuthResponse>;
    createdUserIds.push(body.data.user.id);
    return {
      id: body.data.user.id,
      email: body.data.user.email,
      accessToken: body.data.accessToken,
    };
  }

  async function setupProjectForDeployments(prefix: string) {
    const owner = await registerUser(`${prefix}-owner`);
    const projRes = await request(app)
      .post('/api/v1/projects')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ name: `Worker Project ${prefix}-${crypto.randomUUID().slice(0, 6)}` });
    expect(projRes.status).toBe(201);
    const project = (projRes.body as ApiSuccessResponse<ProjectDetailDTO>).data;
    createdProjectIds.push(project.id);

    const githubInstallationId = createUniqueBigIntId();
    createdInstallationIds.push(githubInstallationId);
    await gitHubInstallationRepository.upsertVerifiedInstallation({
      githubInstallationId,
      appId: BigInt(TEST_APP_ID),
      accountId: createUniqueBigIntId(),
      accountLogin: `worker-org-${githubInstallationId.toString()}`,
      accountType: 'ORGANIZATION',
      targetType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      connectedByUserId: owner.id,
      connectedGithubUserId: createUniqueBigIntId(),
      connectedGithubLogin: 'worker-gh-owner',
      suspendedAt: null,
    });

    await request(app)
      .put(`/api/v1/projects/${project.id}/github/installation`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ installationId: githubInstallationId.toString() });

    await request(app)
      .put(`/api/v1/projects/${project.id}/github/repository`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ repositoryId: '9007199254745555' });

    const envRes = await request(app)
      .post(`/api/v1/projects/${project.id}/environments`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ type: 'PRODUCTION', name: 'Production', slug: 'production', branch: 'main' });
    expect(envRes.status).toBe(201);
    const env = (envRes.body as ApiSuccessResponse<ProjectEnvironmentDTO>).data;

    return { owner, project, env };
  }

  async function queueDeployment(projectId: string, token: string, environmentId: string) {
    const res = await request(app)
      .post(`/api/v1/projects/${projectId}/deployments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ environmentId });
    expect(res.status).toBe(201);
    return (res.body as ApiSuccessResponse<DeploymentDTO>).data;
  }

  async function addMember(
    ownerToken: string,
    projectId: string,
    email: string,
    role: Exclude<ProjectRole, 'OWNER'>,
  ) {
    const res = await request(app)
      .post(`/api/v1/projects/${projectId}/members`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email, role });
    expect(res.status).toBe(201);
  }

  afterAll(async () => {
    if (createdProjectIds.length > 0) {
      await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } });
    }
    if (createdInstallationIds.length > 0) {
      await prisma.gitHubInstallation.deleteMany({
        where: { githubInstallationId: { in: createdInstallationIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  describe('State Machine, Executor Guardrails & Worker Config Safety', () => {
    it('enforces transition rules, blocks unsafe heartbeat ratio, and never succeeds on default unconfigured executor', async () => {
      expect(Object.keys(ALLOWED_DEPLOYMENT_TRANSITIONS).sort()).toEqual([
        'CANCELLED',
        'CANCELLING',
        'CLAIMED',
        'FAILED',
        'QUEUED',
        'RUNNING',
        'SUCCEEDED',
      ]);

      expect(canTransitionDeploymentStatus('QUEUED', 'CLAIMED')).toBe(true);
      expect(canTransitionDeploymentStatus('QUEUED', 'SUCCEEDED')).toBe(false);
      expect(canTransitionDeploymentStatus('CLAIMED', 'SUCCEEDED')).toBe(false);
      expect(canTransitionDeploymentStatus('RUNNING', 'SUCCEEDED')).toBe(true);
      expect(canTransitionDeploymentStatus('SUCCEEDED', 'CANCELLED')).toBe(false);
      expect(canTransitionDeploymentStatus('FAILED', 'QUEUED')).toBe(false);
      expect(canTransitionDeploymentStatus('CANCELLED', 'CLAIMED')).toBe(false);
      expect(() => assertDeploymentTransition('SUCCEEDED', 'CANCELLED')).toThrowError(
        /cannot transition/i,
      );

      expect(() =>
        createDeploymentWorker({ leaseDurationMs: 1000, heartbeatIntervalMs: 500 }),
      ).toThrowError(/Unsafe heartbeat configuration/i);

      const { owner, project, env } = await setupProjectForDeployments('default-exec');
      const dep = await queueDeployment(project.id, owner.accessToken, env.id);

      const defaultWorker = createDeploymentWorker({
        workerId: 'default-prod-guard-worker',
        projectId: project.id,
        variableResolver: (pId, dId) =>
          deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
      });

      const cycle = await defaultWorker.runOnce();
      expect(cycle).toEqual({ processed: true, deploymentId: dep.id });

      const afterRes = await request(app)
        .get(`/api/v1/projects/${project.id}/deployments/${dep.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      const dto = (afterRes.body as ApiSuccessResponse<DeploymentDTO>).data;
      expect(dto.status).toBe('FAILED');
      expect(dto.failureCode).toBe('BUILD_SANDBOX_NOT_IMPLEMENTED');

      // Also verify UnconfiguredDeploymentExecutor directly and ensure CLAIMED cannot jump straight to SUCCEEDED
      const directResult = await unconfiguredDeploymentExecutor.execute({} as DeploymentExecutionContext);
      expect(directResult.outcome).toBe('FAILED');

      const depClaimOnly = await queueDeployment(project.id, owner.accessToken, env.id);
      const claimOnly = await deploymentWorkerRepository.claimNextDeploymentSafely({
        workerId: 'claim-only-worker',
        leaseDurationMs: 10_000,
        projectId: project.id,
      });
      expect(claimOnly).not.toBeNull();
      const skipRunningRes = await deploymentWorkerRepository.completeWithLeaseSafely({
        deploymentId: depClaimOnly.id,
        workerId: 'claim-only-worker',
        leaseToken: claimOnly!.leaseToken,
        result: { outcome: 'SUCCEEDED' },
      });
      expect(skipRunningRes).toEqual({ applied: false, reason: 'INVALID_STATUS' });

      // Clean up claimOnly deployment
      await request(app)
        .post(`/api/v1/projects/${project.id}/deployments/${depClaimOnly.id}/cancel`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({});
    });
  });

  describe('Durable Claiming & Concurrency (FOR UPDATE SKIP LOCKED)', () => {
    it('allows only one worker to claim a single deployment and distributes distinct deployments across concurrent workers', async () => {
      const { owner, project, env } = await setupProjectForDeployments('claim-conc');
      const singleDep = await queueDeployment(project.id, owner.accessToken, env.id);

      // 4 concurrent workers race to claim the exact same QUEUED deployment
      const claimResults = await Promise.all(
        ['w-1', 'w-2', 'w-3', 'w-4'].map((workerId) =>
          deploymentWorkerRepository.claimNextDeploymentSafely({
            workerId,
            leaseDurationMs: 10_000,
            projectId: project.id,
          }),
        ),
      );

      const winners = claimResults.filter((r) => r !== null);
      expect(winners).toHaveLength(1);
      expect(winners[0]!.deployment.id).toBe(singleDep.id);
      expect(winners[0]!.deployment.status).toBe('CLAIMED');
      expect(winners[0]!.leaseToken).toMatch(/^[0-9a-f]{64}$/);

      // Complete singleDep so queue is empty, then queue 3 fresh deployments for multi-worker distribution
      await deploymentWorkerRepository.markRunningSafely({
        deploymentId: singleDep.id,
        workerId: winners[0]!.deployment.workerId!,
        leaseToken: winners[0]!.leaseToken,
        leaseDurationMs: 10_000,
      });
      await deploymentWorkerRepository.completeWithLeaseSafely({
        deploymentId: singleDep.id,
        workerId: winners[0]!.deployment.workerId!,
        leaseToken: winners[0]!.leaseToken,
        result: { outcome: 'SUCCEEDED', summary: 'Cleared' },
      });

      const d1 = await queueDeployment(project.id, owner.accessToken, env.id);
      const d2 = await queueDeployment(project.id, owner.accessToken, env.id);
      const d3 = await queueDeployment(project.id, owner.accessToken, env.id);

      const multiClaims = await Promise.all(
        ['dist-w1', 'dist-w2', 'dist-w3'].map((workerId) =>
          deploymentWorkerRepository.claimNextDeploymentSafely({
            workerId,
            leaseDurationMs: 10_000,
            projectId: project.id,
          }),
        ),
      );

      const claimedIds = multiClaims.map((c) => c?.deployment.id).sort();
      expect(claimedIds).toEqual([d1.id, d2.id, d3.id].sort());
    });
  });

  describe('Lease Expiration, Recovery, Fencing & Heartbeat Renewal', () => {
    it('reclaims expired leases, blocks stale worker writes via fencing tokens, and exhausts maxAttempts cleanly', async () => {
      const { owner, project, env } = await setupProjectForDeployments('lease-fencing');
      const dep = await queueDeployment(project.id, owner.accessToken, env.id);

      // Worker 1 claims, then DB lease expires (simulating crash)
      const claim1 = await deploymentWorkerRepository.claimNextDeploymentSafely({
        workerId: 'stale-w1',
        leaseDurationMs: 5_000,
        projectId: project.id,
      });
      expect(claim1).not.toBeNull();
      const staleToken = claim1!.leaseToken;
      await expireDeploymentLeaseInDb(dep.id, 60);

      // Before reclaim, expired lease itself blocks stale worker writes
      const staleCompleteBeforeReclaim = await deploymentWorkerRepository.completeWithLeaseSafely({
        deploymentId: dep.id,
        workerId: 'stale-w1',
        leaseToken: staleToken,
        result: { outcome: 'SUCCEEDED' },
      });
      expect(staleCompleteBeforeReclaim).toEqual({ applied: false, reason: 'LEASE_EXPIRED' });

      // Worker 2 reclaims expired leases -> moves CLAIMED -> QUEUED (attempt 1/3)
      const reclaimed = await deploymentWorkerRepository.reclaimExpiredLeasesSafely({
        projectId: project.id,
      });
      expect(reclaimed).toHaveLength(1);
      expect(reclaimed[0]).toMatchObject({
        deploymentId: dep.id,
        previousStatus: 'CLAIMED',
        nextStatus: 'QUEUED',
      });

      // Worker 2 claims attempt 2/3 cleanly
      const claim2 = await deploymentWorkerRepository.claimNextDeploymentSafely({
        workerId: 'healthy-w2',
        leaseDurationMs: 20_000,
        projectId: project.id,
      });
      expect(claim2).not.toBeNull();
      expect(claim2!.deployment.attemptCount).toBe(2);
      expect(claim2!.leaseToken).not.toBe(staleToken);

      const eventsBeforeStaleWrites = await prisma.deploymentEvent.findMany({
        where: { deploymentId: dep.id },
        orderBy: { sequence: 'asc' },
      });

      // Stale Worker 1 attempts markRunning, renewLease, and completeWithLease using old token -> ALL rejected
      const staleStart = await deploymentWorkerRepository.markRunningSafely({
        deploymentId: dep.id,
        workerId: 'stale-w1',
        leaseToken: staleToken,
        leaseDurationMs: 10_000,
      });
      expect(staleStart).toEqual({ ok: false, reason: 'LEASE_LOST' });

      const staleRenew = await deploymentWorkerRepository.renewLeaseSafely({
        deploymentId: dep.id,
        workerId: 'stale-w1',
        leaseToken: staleToken,
        leaseDurationMs: 10_000,
      });
      expect(staleRenew.renewed).toBe(false);
      expect(staleRenew.reason).toBe('LEASE_LOST');

      const staleCompleteAfterReclaim = await deploymentWorkerRepository.completeWithLeaseSafely({
        deploymentId: dep.id,
        workerId: 'stale-w1',
        leaseToken: staleToken,
        result: { outcome: 'SUCCEEDED', summary: 'Should be discarded' },
      });
      expect(staleCompleteAfterReclaim).toEqual({ applied: false, reason: 'LEASE_LOST' });

      // Prove authoritative event-write fencing: zero stale worker events were appended
      const eventsAfterStaleWrites = await prisma.deploymentEvent.findMany({
        where: { deploymentId: dep.id },
        orderBy: { sequence: 'asc' },
      });
      expect(eventsAfterStaleWrites).toHaveLength(eventsBeforeStaleWrites.length);
      expect(eventsAfterStaleWrites.map((e) => e.sequence)).toEqual(
        eventsBeforeStaleWrites.map((e) => e.sequence),
      );

      // Healthy Worker 2 completes attempt 2 cleanly -> SUCCEEDED
      const running2 = await deploymentWorkerRepository.markRunningSafely({
        deploymentId: dep.id,
        workerId: 'healthy-w2',
        leaseToken: claim2!.leaseToken,
        leaseDurationMs: 20_000,
      });
      expect(running2.ok).toBe(true);

      const finish2 = await deploymentWorkerRepository.completeWithLeaseSafely({
        deploymentId: dep.id,
        workerId: 'healthy-w2',
        leaseToken: claim2!.leaseToken,
        result: { outcome: 'SUCCEEDED', summary: 'Completed by healthy-w2' },
      });
      expect(finish2.applied).toBe(true);
      if (finish2.applied) {
        expect(finish2.deployment.status).toBe('SUCCEEDED');
      }

      // Max attempts exhaustion test
      const depExhaust = await queueDeployment(project.id, owner.accessToken, env.id);
      await prisma.deployment.update({
        where: { id: depExhaust.id },
        data: { attemptCount: 2, maxAttempts: 3 },
      });
      await deploymentWorkerRepository.claimNextDeploymentSafely({
        workerId: 'crash-w3',
        leaseDurationMs: 1_000,
        projectId: project.id,
      });
      await expireDeploymentLeaseInDb(depExhaust.id, 10);
      const exhaustedReclaim = await deploymentWorkerRepository.reclaimExpiredLeasesSafely({
        projectId: project.id,
      });
      expect(exhaustedReclaim).toHaveLength(1);
      expect(exhaustedReclaim[0]!.nextStatus).toBe('FAILED');
    });

    it('renews lease via active heartbeat during slow execution so work completes without premature expiry', async () => {
      const { owner, project, env } = await setupProjectForDeployments('heartbeat');
      const dep = await queueDeployment(project.id, owner.accessToken, env.id);

      let capturedVariables: ReadonlyArray<{ key: string; value: string; isSecret: boolean }> = [];
      const slowExecutor: DeploymentExecutor = {
        async execute(ctx: DeploymentExecutionContext) {
          capturedVariables = ctx.environmentVariables;
          // Sleep longer than initial 300ms lease so >= 2 heartbeats (80ms) must keep the lease alive
          await new Promise((resolve) => setTimeout(resolve, 420));
          expect(ctx.abortSignal.aborted).toBe(false);
          return { outcome: 'SUCCEEDED', summary: 'Slow job finished under renewed lease' };
        },
      };

      // Add a secret variable to prove snapshot execution resolution
      const secretVal = 'HB_SECRET_SNAPSHOT_999';
      await request(app)
        .post(`/api/v1/projects/${project.id}/environments/${env.id}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'HB_TOKEN', value: secretVal, isSecret: true });

      const depWithVar = await queueDeployment(project.id, owner.accessToken, env.id);
      // Cancel earlier empty dep so worker claims depWithVar directly
      await request(app)
        .post(`/api/v1/projects/${project.id}/deployments/${dep.id}/cancel`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({});

      // Mutate variable AFTER queuing -> worker must see original secretVal from immutable snapshot
      await prisma.projectEnvironmentVariable.updateMany({
        where: { projectId: project.id, environmentId: env.id, key: 'HB_TOKEN' },
        data: { encryptedValue: 'v1:tampered:after:queue' },
      });

      const worker = createDeploymentWorker({
        workerId: 'hb-worker',
        projectId: project.id,
        executor: slowExecutor,
        leaseDurationMs: 300,
        heartbeatIntervalMs: 80,
        variableResolver: (pId, dId) =>
          deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
      });

      const cycle = await worker.runOnce();
      expect(cycle).toEqual({ processed: true, deploymentId: depWithVar.id });
      expect(capturedVariables).toEqual([{ key: 'HB_TOKEN', isSecret: true, value: secretVal }]);

      const finalDto = (
        (
          await request(app)
            .get(`/api/v1/projects/${project.id}/deployments/${depWithVar.id}`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
        ).body as ApiSuccessResponse<DeploymentDTO>
      ).data;
      expect(finalDto.status).toBe('SUCCEEDED');
    });

    it('recovers expired RUNNING and CANCELLING deployments, handles recovery-vs-heartbeat races, and rejects late renewal after reclaim', async () => {
      const { owner, project, env } = await setupProjectForDeployments('running-race');

      // 1. Expired RUNNING lease (< maxAttempts) -> reclaimed back to QUEUED, late heartbeat rejected
      const depRunning = await queueDeployment(project.id, owner.accessToken, env.id);
      const claimRun = await deploymentWorkerRepository.claimNextDeploymentSafely({
        workerId: 'run-crash-w1',
        leaseDurationMs: 5_000,
        projectId: project.id,
      });
      expect(claimRun).not.toBeNull();
      const markRun = await deploymentWorkerRepository.markRunningSafely({
        deploymentId: depRunning.id,
        workerId: 'run-crash-w1',
        leaseToken: claimRun!.leaseToken,
        leaseDurationMs: 5_000,
      });
      expect(markRun.ok).toBe(true);
      await expireDeploymentLeaseInDb(depRunning.id, 10);

      // Concurrent recovery + late heartbeat right after expiry:
      // Neither order can revive the expired lease; if heartbeat holds the FOR UPDATE lock first,
      // SKIP LOCKED skips it and the next sweep reclaims it cleanly.
      const [reclaimedRun, lateHeartbeat] = await Promise.all([
        deploymentWorkerRepository.reclaimExpiredLeasesSafely({
          projectId: project.id,
        }),
        deploymentWorkerRepository.renewLeaseSafely({
          deploymentId: depRunning.id,
          workerId: 'run-crash-w1',
          leaseToken: claimRun!.leaseToken,
          leaseDurationMs: 10_000,
        }),
      ]);
      expect(lateHeartbeat.renewed).toBe(false);
      expect(['LEASE_LOST', 'LEASE_EXPIRED']).toContain(lateHeartbeat.reason);

      const finalReclaim =
        reclaimedRun.length === 1
          ? reclaimedRun
          : await deploymentWorkerRepository.reclaimExpiredLeasesSafely({
              projectId: project.id,
            });
      expect(finalReclaim).toHaveLength(1);
      expect(finalReclaim[0]).toMatchObject({
        deploymentId: depRunning.id,
        previousStatus: 'RUNNING',
        nextStatus: 'QUEUED',
      });

      // Subsequent renewal after reclaim is strictly LEASE_LOST and cannot revive lease
      const postReclaimHeartbeat = await deploymentWorkerRepository.renewLeaseSafely({
        deploymentId: depRunning.id,
        workerId: 'run-crash-w1',
        leaseToken: claimRun!.leaseToken,
        leaseDurationMs: 10_000,
      });
      expect(postReclaimHeartbeat.renewed).toBe(false);
      expect(postReclaimHeartbeat.reason).toBe('LEASE_LOST');

      // Healthy live lease: concurrent heartbeat + recovery BEFORE expiry keeps lease alive without reclaim
      const depLive = await queueDeployment(project.id, owner.accessToken, env.id);
      // Cancel depRunning first so claimNextDeployment picks depLive cleanly
      await request(app)
        .post(`/api/v1/projects/${project.id}/deployments/${depRunning.id}/cancel`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({});

      const claimLive = await deploymentWorkerRepository.claimNextDeploymentSafely({
        workerId: 'live-w1',
        leaseDurationMs: 10_000,
        projectId: project.id,
      });
      expect(claimLive).not.toBeNull();
      const [liveRenew, liveRecovery] = await Promise.all([
        deploymentWorkerRepository.renewLeaseSafely({
          deploymentId: depLive.id,
          workerId: 'live-w1',
          leaseToken: claimLive!.leaseToken,
          leaseDurationMs: 10_000,
        }),
        deploymentWorkerRepository.reclaimExpiredLeasesSafely({
          projectId: project.id,
        }),
      ]);
      expect(liveRenew.renewed).toBe(true);
      expect(liveRecovery).toEqual([]);

      // User cancels while still CLAIMED -> CANCELLING; expired lease recovery finalizes CANCELLING -> CANCELLED
      const cancelClaimedRes = await request(app)
        .post(`/api/v1/projects/${project.id}/deployments/${depLive.id}/cancel`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ reason: 'Cancelled before start' });
      expect(cancelClaimedRes.status).toBe(200);
      expect((cancelClaimedRes.body as ApiSuccessResponse<DeploymentDTO>).data.status).toBe(
        'CANCELLING',
      );

      // Force DB lease expiration, then reclaim CANCELLING -> CANCELLED
      await expireDeploymentLeaseInDb(depLive.id, 60);
      const reclaimedCancelling = await deploymentWorkerRepository.reclaimExpiredLeasesSafely({
        projectId: project.id,
      });
      expect(reclaimedCancelling).toHaveLength(1);
      expect(reclaimedCancelling[0]).toMatchObject({
        deploymentId: depLive.id,
        previousStatus: 'CANCELLING',
        nextStatus: 'CANCELLED',
      });

      // Expired RUNNING lease at maxAttempts -> terminal FAILED (LEASE_EXPIRED_MAX_ATTEMPTS)
      const depRunMax = await queueDeployment(project.id, owner.accessToken, env.id);
      await prisma.deployment.update({
        where: { id: depRunMax.id },
        data: { attemptCount: 2, maxAttempts: 3 },
      });
      const claimRunMax = await deploymentWorkerRepository.claimNextDeploymentSafely({
        workerId: 'run-max-w',
        leaseDurationMs: 5_000,
        projectId: project.id,
      });
      await deploymentWorkerRepository.markRunningSafely({
        deploymentId: depRunMax.id,
        workerId: 'run-max-w',
        leaseToken: claimRunMax!.leaseToken,
        leaseDurationMs: 5_000,
      });
      await expireDeploymentLeaseInDb(depRunMax.id, 10);
      const exhaustedRunReclaim = await deploymentWorkerRepository.reclaimExpiredLeasesSafely({
        projectId: project.id,
      });
      expect(exhaustedRunReclaim).toHaveLength(1);
      expect(exhaustedRunReclaim[0]).toMatchObject({
        deploymentId: depRunMax.id,
        previousStatus: 'RUNNING',
        nextStatus: 'FAILED',
      });
      const runMaxRow = await prisma.deployment.findUniqueOrThrow({ where: { id: depRunMax.id } });
      expect(runMaxRow.failureCode).toBe('LEASE_EXPIRED_MAX_ATTEMPTS');
    });

    it('survives transient heartbeat DB errors, aborts on active-executor lease loss, and rejects stale completion without event pollution', async () => {
      const { owner, project, env } = await setupProjectForDeployments('hb-db-loss');

      // Part A: Transient DB error on 1st heartbeat recovers on 2nd heartbeat and finishes SUCCEEDED
      const depTransient = await queueDeployment(project.id, owner.accessToken, env.id);
      let hbCalls = 0;
      const transientRepo = {
        ...deploymentWorkerRepository,
        renewLeaseSafely: async (
          params: Parameters<typeof deploymentWorkerRepository.renewLeaseSafely>[0],
        ) => {
          hbCalls += 1;
          if (hbCalls === 1) {
            throw new Error('Simulated transient DB connection drop');
          }
          return deploymentWorkerRepository.renewLeaseSafely(params);
        },
      };

      const resilientWorker = createDeploymentWorker({
        workerId: 'hb-transient-worker',
        projectId: project.id,
        workerRepository: transientRepo,
        leaseDurationMs: 320,
        heartbeatIntervalMs: 70,
        executor: {
          async execute(ctx) {
            await new Promise((resolve) => setTimeout(resolve, 400));
            expect(ctx.abortSignal.aborted).toBe(false);
            return { outcome: 'SUCCEEDED', summary: 'Recovered after single DB heartbeat drop' };
          },
        },
        variableResolver: (pId, dId) =>
          deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
      });

      await resilientWorker.runOnce();
      const afterTransient = await prisma.deployment.findUniqueOrThrow({
        where: { id: depTransient.id },
      });
      expect(hbCalls).toBeGreaterThanOrEqual(2);
      expect(afterTransient.status).toBe('SUCCEEDED');

      // Part B: Prolonged heartbeat outage causes lease expiry -> Worker 2 reclaims & finishes SUCCEEDED;
      // Worker 1 regains DB on heartbeat, detects LEASE_LOST, aborts active executor, and stale completion is discarded.
      const depLost = await queueDeployment(project.id, owner.accessToken, env.id);
      let w1Started!: () => void;
      const w1StartedPromise = new Promise<void>((resolve) => {
        w1Started = resolve;
      });
      let allowW1Exit!: () => void;
      const w1ExitGate = new Promise<void>((resolve) => {
        allowW1Exit = resolve;
      });

      let dropW1Heartbeats = true;
      let w1SawAbort = false;
      const flakyRepo = {
        ...deploymentWorkerRepository,
        renewLeaseSafely: async (
          params: Parameters<typeof deploymentWorkerRepository.renewLeaseSafely>[0],
        ) => {
          if (dropW1Heartbeats) {
            throw new Error('Simulated DB outage during heartbeat');
          }
          return deploymentWorkerRepository.renewLeaseSafely(params);
        },
      };

      const worker1 = createDeploymentWorker({
        workerId: 'active-loss-w1',
        projectId: project.id,
        workerRepository: flakyRepo,
        leaseDurationMs: 140,
        heartbeatIntervalMs: 40,
        executor: {
          async execute(ctx) {
            ctx.abortSignal.addEventListener('abort', () => {
              w1SawAbort = true;
            });
            w1Started();
            await w1ExitGate;
            // Even returning SUCCEEDED after lease loss must be rejected
            return { outcome: 'SUCCEEDED', summary: 'Stale worker attempt 1 must be discarded' };
          },
        },
        variableResolver: (pId, dId) =>
          deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
      });

      const worker2 = createDeploymentWorker({
        workerId: 'takeover-w2',
        projectId: project.id,
        leaseDurationMs: 5_000,
        heartbeatIntervalMs: 1_000,
        executor: {
          execute: () => Promise.resolve({ outcome: 'SUCCEEDED', summary: 'Attempt 2 succeeded' }),
        },
        variableResolver: (pId, dId) =>
          deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
      });

      const w1Promise = worker1.runOnce();
      await w1StartedPromise;

      // Wait past Worker 1's 140ms lease while Worker 1's heartbeats are failing
      await new Promise((resolve) => setTimeout(resolve, 220));
      const w2Cycle = await worker2.runOnce();
      expect(w2Cycle).toEqual({ processed: true, deploymentId: depLost.id });

      // Restore Worker 1's DB connection -> heartbeat detects LEASE_LOST -> fires AbortSignal
      dropW1Heartbeats = false;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(w1SawAbort).toBe(true);

      allowW1Exit();
      await w1Promise;

      const finalLostRow = await prisma.deployment.findUniqueOrThrow({ where: { id: depLost.id } });
      expect(finalLostRow.status).toBe('SUCCEEDED');
      expect(finalLostRow.attemptCount).toBe(2);

      const finalEvents = await prisma.deploymentEvent.findMany({
        where: { deploymentId: depLost.id },
        orderBy: { sequence: 'asc' },
      });
      // Worker 1 can appear ONLY on attempt 1 claimed/started + system lease_expired, never after attempt 2 SUCCEEDED
      const lastEvent = finalEvents[finalEvents.length - 1]!;
      expect(lastEvent.type).toBe('DEPLOYMENT_SUCCEEDED');
      expect(lastEvent.workerId).toBe('takeover-w2');
      expect(finalEvents.filter((e) => e.workerId === 'active-loss-w1')).toHaveLength(3);
    });

    it('rejects application-host clock skew (future or past) because lease validity and expiry rely exclusively on PostgreSQL clock_timestamp()', async () => {
      const { owner, project, env } = await setupProjectForDeployments('clock-skew');

      // Case 1: App host clock is +1 hour ahead of PostgreSQL -> CANNOT trigger premature reclaim or write skewed lease_expires_at
      const depFutureSkew = await queueDeployment(project.id, owner.accessToken, env.id);
      const claim1 = await deploymentWorkerRepository.claimNextDeploymentSafely({
        workerId: 'skew-future-w1',
        leaseDurationMs: 15_000,
        projectId: project.id,
      });
      expect(claim1).not.toBeNull();
      const mark1 = await deploymentWorkerRepository.markRunningSafely({
        deploymentId: depFutureSkew.id,
        workerId: 'skew-future-w1',
        leaseToken: claim1!.leaseToken,
        leaseDurationMs: 15_000,
      });
      expect(mark1.ok).toBe(true);

      await withSkewedHostClock(3_600_000, async () => {
        // Host clock is +1h ahead, but DB lease still has ~15s left -> must NOT reclaim
        const prematureReclaim = await deploymentWorkerRepository.reclaimExpiredLeasesSafely({
          projectId: project.id,
        });
        expect(prematureReclaim).toEqual([]);

        // Renewal writes lease_expires_at using DB clock_timestamp() + 10s, NOT skewed host +1h
        const renewed = await deploymentWorkerRepository.renewLeaseSafely({
          deploymentId: depFutureSkew.id,
          workerId: 'skew-future-w1',
          leaseToken: claim1!.leaseToken,
          leaseDurationMs: 10_000,
        });
        expect(renewed.renewed).toBe(true);

        const remainingRows = await prisma.$queryRaw<Array<{ remaining_ms: number }>>`
          SELECT EXTRACT(EPOCH FROM (lease_expires_at - (clock_timestamp() AT TIME ZONE 'UTC')))::float8 * 1000 AS remaining_ms
          FROM deployments
          WHERE id = ${depFutureSkew.id}::uuid
        `;
        expect(remainingRows[0]!.remaining_ms).toBeGreaterThan(2_000);
        expect(remainingRows[0]!.remaining_ms).toBeLessThan(20_000);

        // User cancellation sees active DB lease despite +1h host clock skew -> CANCELLING (not immediate CANCELLED)
        const cancelActive = await deploymentRepository.cancelDeploymentSafely({
          projectId: project.id,
          deploymentId: depFutureSkew.id,
          actorUserId: owner.id,
          reason: 'Cancel during +1h host skew',
        });
        expect(cancelActive.deployment.status).toBe('CANCELLING');
      });

      // Finish depFutureSkew cleanly
      await deploymentWorkerRepository.completeWithLeaseSafely({
        deploymentId: depFutureSkew.id,
        workerId: 'skew-future-w1',
        leaseToken: claim1!.leaseToken,
        result: { outcome: 'CANCELLED' },
      });

      // Case 2: App host clock is -1 hour behind PostgreSQL while DB lease is expired -> CANNOT permit late renewal or completion
      const depPastSkew = await queueDeployment(project.id, owner.accessToken, env.id);
      const claim2 = await deploymentWorkerRepository.claimNextDeploymentSafely({
        workerId: 'skew-past-w1',
        leaseDurationMs: 5_000,
        projectId: project.id,
      });
      expect(claim2).not.toBeNull();
      await deploymentWorkerRepository.markRunningSafely({
        deploymentId: depPastSkew.id,
        workerId: 'skew-past-w1',
        leaseToken: claim2!.leaseToken,
        leaseDurationMs: 5_000,
      });
      await expireDeploymentLeaseInDb(depPastSkew.id, 15);

      await withSkewedHostClock(-3_600_000, async () => {
        // Host clock is -1h in the past, but DB lease is expired -> renew, markRunning, complete MUST all reject as LEASE_EXPIRED
        const lateRenew = await deploymentWorkerRepository.renewLeaseSafely({
          deploymentId: depPastSkew.id,
          workerId: 'skew-past-w1',
          leaseToken: claim2!.leaseToken,
          leaseDurationMs: 30_000,
        });
        expect(lateRenew.renewed).toBe(false);
        expect(lateRenew.reason).toBe('LEASE_EXPIRED');

        const lateComplete = await deploymentWorkerRepository.completeWithLeaseSafely({
          deploymentId: depPastSkew.id,
          workerId: 'skew-past-w1',
          leaseToken: claim2!.leaseToken,
          result: { outcome: 'SUCCEEDED', summary: 'Should fail on DB expiry' },
        });
        expect(lateComplete).toEqual({ applied: false, reason: 'LEASE_EXPIRED' });

        // Recovery still detects expired DB lease despite -1h host clock skew
        const recovered = await deploymentWorkerRepository.reclaimExpiredLeasesSafely({
          projectId: project.id,
        });
        expect(recovered).toHaveLength(1);
        expect(recovered[0]).toMatchObject({
          deploymentId: depPastSkew.id,
          previousStatus: 'RUNNING',
          nextStatus: 'QUEUED',
        });
      });

      await deploymentRepository.cancelDeploymentSafely({
        projectId: project.id,
        deploymentId: depPastSkew.id,
        actorUserId: owner.id,
      });

      // Also verify cancelDeploymentSafely treats an actually expired RUNNING lease as CANCELLED directly under -1h host skew
      const depCancelSkew = await queueDeployment(project.id, owner.accessToken, env.id);
      const claim3 = await deploymentWorkerRepository.claimNextDeploymentSafely({
        workerId: 'skew-cancel-w1',
        leaseDurationMs: 5_000,
        projectId: project.id,
      });
      await deploymentWorkerRepository.markRunningSafely({
        deploymentId: depCancelSkew.id,
        workerId: 'skew-cancel-w1',
        leaseToken: claim3!.leaseToken,
        leaseDurationMs: 5_000,
      });
      await expireDeploymentLeaseInDb(depCancelSkew.id, 15);
      // Cancel depPastSkew first? Actually cancelDeploymentSafely targets depCancelSkew by ID
      await withSkewedHostClock(-3_600_000, async () => {
        const cancelExpired = await deploymentRepository.cancelDeploymentSafely({
          projectId: project.id,
          deploymentId: depCancelSkew.id,
          actorUserId: owner.id,
          reason: 'Cancel expired lease during -1h host skew',
        });
        expect(cancelExpired.deployment.status).toBe('CANCELLED');
      });
    });
  });

  describe('Deterministic Cancellation Races, Retries & Graceful Shutdown', () => {
    it('prevents a racing active worker from publishing SUCCEEDED after user cancellation sets CANCELLING', async () => {
      const { owner, project, env } = await setupProjectForDeployments('cancel-race');
      const dep = await queueDeployment(project.id, owner.accessToken, env.id);

      let markExecStarted!: () => void;
      const execStarted = new Promise<void>((resolve) => {
        markExecStarted = resolve;
      });
      let allowExecReturn!: () => void;
      const execGate = new Promise<void>((resolve) => {
        allowExecReturn = resolve;
      });

      let sawAbortSignal = false;
      const racingExecutor: DeploymentExecutor = {
        async execute(ctx) {
          ctx.abortSignal.addEventListener('abort', () => {
            sawAbortSignal = true;
          });
          markExecStarted();
          await execGate;
          // Intentionally try returning SUCCEEDED even after abort to prove DB cancellation guard!
          return { outcome: 'SUCCEEDED', summary: 'Late success should be converted to CANCELLED' };
        },
      };

      const worker = createDeploymentWorker({
        workerId: 'cancel-race-worker',
        projectId: project.id,
        executor: racingExecutor,
        leaseDurationMs: 5_000,
        heartbeatIntervalMs: 60,
        variableResolver: (pId, dId) =>
          deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
      });

      const workerPromise = worker.runOnce();
      await execStarted;

      // User cancels while executor is active in RUNNING
      const cancelRes = await request(app)
        .post(`/api/v1/projects/${project.id}/deployments/${dep.id}/cancel`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ reason: 'User aborted build' });
      expect(cancelRes.status).toBe(200);
      const cancelDto = (cancelRes.body as ApiSuccessResponse<DeploymentDTO>).data;
      expect(cancelDto.status).toBe('CANCELLING');

      // Wait briefly so heartbeat observes CANCELLING and fires AbortSignal
      await new Promise((resolve) => setTimeout(resolve, 180));
      expect(sawAbortSignal).toBe(true);

      // Release executor -> returns SUCCEEDED -> repository forces transition CANCELLING -> CANCELLED
      allowExecReturn();
      await workerPromise;

      const finalRes = await request(app)
        .get(`/api/v1/projects/${project.id}/deployments/${dep.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      const finalDto = (finalRes.body as ApiSuccessResponse<DeploymentDTO>).data;
      expect(finalDto.status).toBe('CANCELLED');
      expect(finalDto.finishedAt).not.toBeNull();

      // Cancelling SUCCEEDED deployment returns 409 conflict
      const depDone = await queueDeployment(project.id, owner.accessToken, env.id);
      const okWorker = createDeploymentWorker({
        workerId: 'done-worker',
        projectId: project.id,
        executor: { execute: () => Promise.resolve({ outcome: 'SUCCEEDED' }) },
        variableResolver: (pId, dId) =>
          deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
      });
      await okWorker.runOnce();

      const lateCancel = await request(app)
        .post(`/api/v1/projects/${project.id}/deployments/${depDone.id}/cancel`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({});
      expect(lateCancel.status).toBe(409);
      expect((lateCancel.body as ApiErrorResponse).error.code).toBe(
        'INVALID_DEPLOYMENT_TRANSITION',
      );
    });

    it('handles retryable worker failures and graceful worker shutdown cleanly without cancelling in-flight work', async () => {
      const { owner, project, env } = await setupProjectForDeployments('retry-shutdown');
      const retryDep = await queueDeployment(project.id, owner.accessToken, env.id);

      let attemptNum = 0;
      const retryExecutor: DeploymentExecutor = {
        execute() {
          attemptNum += 1;
          if (attemptNum === 1) {
            return Promise.resolve({
              outcome: 'FAILED',
              failureCode: 'TRANSIENT_WORKER_IO',
              failureMessage: 'Temporary IO failure',
              retryable: true,
            });
          }
          return Promise.resolve({ outcome: 'SUCCEEDED', summary: 'Recovered on attempt 2' });
        },
      };

      const retryWorker = createDeploymentWorker({
        workerId: 'retry-worker',
        projectId: project.id,
        executor: retryExecutor,
        variableResolver: (pId, dId) =>
          deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
      });

      await retryWorker.runOnce();
      const midState = (
        (
          await request(app)
            .get(`/api/v1/projects/${project.id}/deployments/${retryDep.id}`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
        ).body as ApiSuccessResponse<DeploymentDTO>
      ).data;
      expect(midState.status).toBe('QUEUED');
      expect(midState.attemptCount).toBe(1);

      await retryWorker.runOnce();
      const finalRetryState = (
        (
          await request(app)
            .get(`/api/v1/projects/${project.id}/deployments/${retryDep.id}`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
        ).body as ApiSuccessResponse<DeploymentDTO>
      ).data;
      expect(finalRetryState.status).toBe('SUCCEEDED');
      expect(finalRetryState.attemptCount).toBe(2);

      // Graceful worker shutdown: starts 2 deployments in queue; stop() waits for active 1st job to finish SUCCEEDED
      // and stops loop before claiming the 2nd job!
      const g1 = await queueDeployment(project.id, owner.accessToken, env.id);
      const g2 = await queueDeployment(project.id, owner.accessToken, env.id);

      let g1Started!: () => void;
      const g1StartedPromise = new Promise<void>((resolve) => {
        g1Started = resolve;
      });
      let finishG1!: () => void;
      const finishG1Promise = new Promise<void>((resolve) => {
        finishG1 = resolve;
      });

      const gracefulWorker = createDeploymentWorker({
        workerId: 'graceful-worker',
        projectId: project.id,
        pollIntervalMs: 500,
        leaseDurationMs: 5_000,
        heartbeatIntervalMs: 100,
        executor: {
          async execute(ctx) {
            expect(ctx.deploymentId).toBe(g1.id);
            g1Started();
            await finishG1Promise;
            expect(ctx.abortSignal.aborted).toBe(false);
            return { outcome: 'SUCCEEDED', summary: 'Finished gracefully before exit' };
          },
        },
        variableResolver: (pId, dId) =>
          deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
      });

      gracefulWorker.start();
      await g1StartedPromise;

      const stopPromise = gracefulWorker.stop();
      await new Promise((resolve) => setTimeout(resolve, 60));
      finishG1();
      await stopPromise;
      expect(gracefulWorker.isRunning()).toBe(false);

      const g1After = (
        (
          await request(app)
            .get(`/api/v1/projects/${project.id}/deployments/${g1.id}`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
        ).body as ApiSuccessResponse<DeploymentDTO>
      ).data;
      const g2After = (
        (
          await request(app)
            .get(`/api/v1/projects/${project.id}/deployments/${g2.id}`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
        ).body as ApiSuccessResponse<DeploymentDTO>
      ).data;

      expect(g1After.status).toBe('SUCCEEDED');
      expect(g2After.status).toBe('QUEUED');

      // Exhaustion of maxAttempts via retryable failures -> transitions to terminal FAILED on final attempt
      const maxRetryDep = await queueDeployment(project.id, owner.accessToken, env.id);
      await prisma.deployment.update({
        where: { id: maxRetryDep.id },
        data: { maxAttempts: 2 },
      });
      // Cancel g2 so maxRetryDep is next in FIFO order
      await request(app)
        .post(`/api/v1/projects/${project.id}/deployments/${g2.id}/cancel`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({});

      const alwaysRetryableWorker = createDeploymentWorker({
        workerId: 'max-retry-worker',
        projectId: project.id,
        executor: {
          execute: () =>
            Promise.resolve({
              outcome: 'FAILED',
              failureCode: 'UPSTREAM_BUSY',
              failureMessage: 'Still failing',
              retryable: true,
            }),
        },
        variableResolver: (pId, dId) =>
          deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
      });
      await alwaysRetryableWorker.runOnce();
      await alwaysRetryableWorker.runOnce();
      const maxRetryAfter = await prisma.deployment.findUniqueOrThrow({
        where: { id: maxRetryDep.id },
      });
      expect(maxRetryAfter.status).toBe('FAILED');
      expect(maxRetryAfter.attemptCount).toBe(2);
      expect(maxRetryAfter.failureCode).toBe('UPSTREAM_BUSY');
      expect(maxRetryAfter.finishedAt).not.toBeNull();

      // Unexpected executor exception -> transitions to FAILED, redacts secret material, no retry
      const throwDep = await queueDeployment(project.id, owner.accessToken, env.id);
      const throwingWorker = createDeploymentWorker({
        workerId: 'throw-worker',
        projectId: project.id,
        executor: {
          execute: () => Promise.reject(new Error('Crash with ghs_secretExceptionToken999')),
        },
        variableResolver: (pId, dId) =>
          deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
      });
      await throwingWorker.runOnce();
      const throwAfter = await prisma.deployment.findUniqueOrThrow({ where: { id: throwDep.id } });
      expect(throwAfter.status).toBe('FAILED');
      expect(throwAfter.failureCode).toBe('DEPLOYMENT_EXECUTOR_ERROR');
      expect(throwAfter.failureMessage).not.toContain('ghs_secretExceptionToken999');
      expect(throwAfter.attemptCount).toBe(1);

      // Cancel while CLAIMED (before markRunningSafely): executor must NOT even be invoked
      const claimedCancelDep = await queueDeployment(project.id, owner.accessToken, env.id);
      const preClaim = await deploymentWorkerRepository.claimNextDeploymentSafely({
        workerId: 'claimed-cancel-worker',
        leaseDurationMs: 10_000,
        projectId: project.id,
      });
      expect(preClaim).not.toBeNull();
      const cancelWhileClaimed = await request(app)
        .post(`/api/v1/projects/${project.id}/deployments/${claimedCancelDep.id}/cancel`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({});
      expect((cancelWhileClaimed.body as ApiSuccessResponse<DeploymentDTO>).data.status).toBe(
        'CANCELLING',
      );
      const markCancelled = await deploymentWorkerRepository.markRunningSafely({
        deploymentId: claimedCancelDep.id,
        workerId: 'claimed-cancel-worker',
        leaseToken: preClaim!.leaseToken,
        leaseDurationMs: 10_000,
      });
      expect(markCancelled).toEqual({ ok: false, reason: 'CANCEL_REQUESTED' });
      const finalizeClaimedCancel = await deploymentWorkerRepository.completeWithLeaseSafely({
        deploymentId: claimedCancelDep.id,
        workerId: 'claimed-cancel-worker',
        leaseToken: preClaim!.leaseToken,
        result: { outcome: 'CANCELLED' },
      });
      expect(finalizeClaimedCancel.applied).toBe(true);
      if (finalizeClaimedCancel.applied) {
        expect(finalizeClaimedCancel.deployment.status).toBe('CANCELLED');
      }
    });
  });

  describe('Execution Events API, Pagination, RBAC, Cross-Project Isolation & Secret Redaction', () => {
    it('returns ordered paginated deployment events, enforces RBAC/cross-project 404, and never leaks secrets or lease tokens', async () => {
      const { owner, project, env } = await setupProjectForDeployments('events-rbac');
      const dev = await registerUser('events-dev');
      const viewer = await registerUser('events-viewer');
      const outsider = await registerUser('events-outsider');
      const { owner: otherOwner, project: otherProject } = await setupProjectForDeployments('events-other');

      await addMember(owner.accessToken, project.id, dev.email, 'DEVELOPER');
      await addMember(owner.accessToken, project.id, viewer.email, 'VIEWER');

      const canarySecret = 'CANARY_EVENT_SECRET_MUST_NOT_LEAK_777';
      await request(app)
        .post(`/api/v1/projects/${project.id}/environments/${env.id}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'APP_SECRET', value: canarySecret, isSecret: true });

      const dep = await queueDeployment(project.id, owner.accessToken, env.id);

      const infoSpy = vi.spyOn(logger, 'info');
      const warnSpy = vi.spyOn(logger, 'warn');
      const errorSpy = vi.spyOn(logger, 'error');

      try {
        const worker = createDeploymentWorker({
          workerId: 'events-worker',
          projectId: project.id,
          executor: {
            execute: () => Promise.resolve({ outcome: 'SUCCEEDED', summary: 'Events verified' }),
          },
          variableResolver: (pId, dId) =>
            deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
        });
        await worker.runOnce();

        // Check events endpoint across /api/v1 and /api alias, pagination, and RBAC roles
        const v1Page1 = await request(app)
          .get(`/api/v1/projects/${project.id}/deployments/${dep.id}/events?page=1&limit=2`)
          .set('Authorization', `Bearer ${dev.accessToken}`);
        expect(v1Page1.status).toBe(200);
        const page1Body = (v1Page1.body as ApiSuccessResponse<PaginatedDeploymentEventsResponse>)
          .data;
        expect(page1Body.items.map((e) => e.type)).toEqual([
          'DEPLOYMENT_QUEUED',
          'DEPLOYMENT_CLAIMED',
        ]);
        expect(page1Body.items.map((e) => e.sequence)).toEqual([1, 2]);
        expect(page1Body.pagination.hasNextPage).toBe(true);

        const aliasPage2 = await request(app)
          .get(`/api/projects/${project.id}/deployments/${dep.id}/events?page=2&limit=2`)
          .set('Authorization', `Bearer ${viewer.accessToken}`);
        expect(aliasPage2.status).toBe(200);
        const page2Body = (aliasPage2.body as ApiSuccessResponse<PaginatedDeploymentEventsResponse>)
          .data;
        expect(page2Body.items.map((e) => e.type)).toEqual([
          'DEPLOYMENT_STARTED',
          'DEPLOYMENT_SUCCEEDED',
        ]);
        expect(page2Body.items.map((e) => e.sequence)).toEqual([3, 4]);

        // Outsider & cross-project access return hidden 404
        const outsiderEvents = await request(app)
          .get(`/api/v1/projects/${project.id}/deployments/${dep.id}/events`)
          .set('Authorization', `Bearer ${outsider.accessToken}`);
        expect(outsiderEvents.status).toBe(404);
        expect((outsiderEvents.body as ApiErrorResponse).error.code).toBe('PROJECT_NOT_FOUND');

        const crossEvents = await request(app)
          .get(`/api/v1/projects/${otherProject.id}/deployments/${dep.id}/events`)
          .set('Authorization', `Bearer ${otherOwner.accessToken}`);
        expect(crossEvents.status).toBe(404);
        expect((crossEvents.body as ApiErrorResponse).error.code).toBe('DEPLOYMENT_NOT_FOUND');

        // Confirm valid DTO & zero secrets or leaseToken exposure in responses or logs
        const detailRes = await request(app)
          .get(`/api/v1/projects/${project.id}/deployments/${dep.id}`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(deploymentDtoSchema.safeParse((detailRes.body as ApiSuccessResponse<DeploymentDTO>).data).success).toBe(
          true,
        );

        const serialized = [
          JSON.stringify(detailRes.body),
          JSON.stringify(v1Page1.body),
          JSON.stringify(aliasPage2.body),
        ].join('\n');
        expect(serialized).not.toContain(canarySecret);
        expect(serialized).not.toContain('leaseToken');

        const logs = [...infoSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
          .map((args) => JSON.stringify(args))
          .join('\n');
        expect(logs).not.toContain(canarySecret);
        expect(logs).not.toContain('leaseToken');
      } finally {
        infoSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });
});

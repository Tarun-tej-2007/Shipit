import crypto from 'node:crypto';
import {
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type AuthResponse,
  type GitHubWebhookAckDTO,
  type ProjectDetailDTO,
  type ProjectGitHubConnectionDTO,
  type ProjectGitHubRepositoryConnectionDTO,
  projectGitHubRepositoryConnectionDtoSchema,
  type ProjectGitHubRepositorySyncResponseDTO,
  projectGitHubRepositorySyncResponseDtoSchema,
} from '@shipit/shared';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { logger } from '../src/config/logger.js';
import {
  classifyGitHubSyncError,
  computeSyncRetryDelayMs,
  createGitHubIntegration,
  FetchGitHubApiClient,
  GitHubApiError,
  GitHubRateLimitError,
  InMemoryOAuthStateStore,
  parseGitHubEnv,
  parseGitHubRetryDelayMs,
  type SyncRetryExecutionOptions,
} from '../src/integrations/github/index.js';
import { gitHubInstallationRepository } from '../src/repositories/githubInstallation.repository.js';
import { prisma } from '../src/repositories/prisma.js';
import { projectGitHubRepositoryRepository } from '../src/repositories/projectGitHubRepository.repository.js';
import { createProjectGitHubRepositoryService } from '../src/services/projectGitHubRepository.service.js';

const TEST_APP_ID = '992233';
const TEST_WEBHOOK_SECRET = 'sync-reliability-webhook-secret-992233';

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

function signWebhookPayload(payload: string): string {
  const digest = crypto.createHmac('sha256', TEST_WEBHOOK_SECRET).update(payload).digest('hex');
  return `sha256=${digest}`;
}

interface RawRepoSpec {
  id: string;
  name: string;
  fullName?: string;
  ownerId?: string;
  ownerLogin?: string;
  ownerType?: 'User' | 'Organization';
  description?: string | null;
  isPrivate?: boolean;
  defaultBranch?: string;
  htmlUrl?: string;
  archived?: boolean;
  disabled?: boolean;
}

function buildRawRepoJsonItem(params: RawRepoSpec): string {
  const ownerLogin = params.ownerLogin ?? 'reliability-org';
  const fullName = params.fullName ?? `${ownerLogin}/${params.name}`;
  const htmlUrl = params.htmlUrl ?? `https://github.com/${fullName}`;
  return `{"id":${params.id},"node_id":${JSON.stringify(`R_${params.name}`)},"name":${JSON.stringify(params.name)},"full_name":${JSON.stringify(fullName)},"owner":{"id":${params.ownerId ?? '9007199254740995'},"login":${JSON.stringify(ownerLogin)},"type":${JSON.stringify(params.ownerType ?? 'Organization')}},"description":${JSON.stringify(params.description ?? null)},"private":${JSON.stringify(params.isPrivate ?? false)},"default_branch":${JSON.stringify(params.defaultBranch ?? 'main')},"html_url":${JSON.stringify(htmlUrl)},"archived":${JSON.stringify(params.archived ?? false)},"disabled":${JSON.stringify(params.disabled ?? false)}}`;
}

describe('Phase 2.2.6.3 — Repository Synchronization Reliability & Observability', () => {
  const keyPair = generateTestKeyPair();
  const githubEnv = parseGitHubEnv({
    GITHUB_APP_ID: TEST_APP_ID,
    GITHUB_APP_CLIENT_ID: 'Iv1.rel992233',
    GITHUB_APP_CLIENT_SECRET: 'rel-client-secret-do-not-leak',
    GITHUB_APP_PRIVATE_KEY: keyPair.privateKey,
    GITHUB_APP_NAME: 'shipit-reliability-test-app',
    GITHUB_APP_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
  });

  const baseApp = createApp();
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdInstallationIds: bigint[] = [];
  const createdWebhookDeliveryIds: string[] = [];

  const fastRetryOptions: SyncRetryExecutionOptions = {
    maxAttempts: 3,
    baseDelayMs: 5,
    maxDelayMs: 25,
    maxRetryAfterWaitMs: 50,
    randomFn: () => 0.5,
  };

  function buildReliableApp(
    fetchFn: typeof fetch,
    overrideRetryOptions: SyncRetryExecutionOptions = fastRetryOptions,
  ) {
    const integration = createGitHubIntegration(githubEnv, {
      stateStore: new InMemoryOAuthStateStore(false),
      apiClient: new FetchGitHubApiClient({ fetchFn }),
      syncRetryOptions: overrideRetryOptions,
    });
    const repoService = createProjectGitHubRepositoryService({
      repositoryDiscoveryService: integration.repositoryDiscoveryService,
      retryOptions: overrideRetryOptions,
    });
    const app = createApp({
      gitHubInstallationService: integration.installationService,
      gitHubWebhookService: integration.webhookService,
      gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
      projectGitHubRepositoryService: repoService,
    });
    return { app, integration, repoService };
  }

  async function registerUser(prefix: string) {
    const email = `${prefix}-${crypto.randomUUID()}@reliab.shipit.local`;
    const res = await request(baseApp).post('/api/v1/auth/register').send({
      name: `Reliability ${prefix}`,
      email,
      password: 'ReliabilityPassword123',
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

  async function createProject(ownerToken: string, name: string) {
    const res = await request(baseApp)
      .post('/api/v1/projects')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name });
    expect(res.status).toBe(201);
    const body = res.body as ApiSuccessResponse<ProjectDetailDTO>;
    createdProjectIds.push(body.data.id);
    return body.data;
  }

  async function seedInstallation(params: { userId: string }) {
    const githubInstallationId = createUniqueBigIntId();
    createdInstallationIds.push(githubInstallationId);
    return gitHubInstallationRepository.upsertVerifiedInstallation({
      githubInstallationId,
      appId: BigInt(TEST_APP_ID),
      accountId: createUniqueBigIntId(),
      accountLogin: `rel-org-${githubInstallationId.toString().slice(-4)}`,
      accountType: 'ORGANIZATION',
      targetType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      connectedByUserId: params.userId,
      connectedGithubUserId: createUniqueBigIntId(),
      connectedGithubLogin: `rel-user-${githubInstallationId.toString().slice(-4)}`,
      suspendedAt: null,
    });
  }

  async function linkAndSelect(params: {
    app: ReturnType<typeof createApp>;
    projectId: string;
    token: string;
    installationId: bigint;
    repositoryId: string;
  }) {
    const linkRes = await request(params.app)
      .put(`/api/v1/projects/${params.projectId}/github/installation`)
      .set('Authorization', `Bearer ${params.token}`)
      .send({ installationId: params.installationId.toString() });
    expect(linkRes.status).toBe(200);
    expect((linkRes.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data.connected).toBe(
      true,
    );

    const selectRes = await request(params.app)
      .put(`/api/v1/projects/${params.projectId}/github/repository`)
      .set('Authorization', `Bearer ${params.token}`)
      .send({ repositoryId: params.repositoryId });
    expect(selectRes.status).toBe(200);
    return (selectRes.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data;
  }

  function createDiscoveryMock(
    getRepos: () => RawRepoSpec[],
    options: {
      onDiscoveryAttempt?: (
        attemptCall: number,
        url: string,
      ) => Response | Promise<Response | undefined> | undefined | Promise<never>;
    } = {},
  ) {
    const tokenSecret = `ghs_rel_${crypto.randomBytes(16).toString('hex')}`;
    let discoveryCallCount = 0;
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/access_tokens')) {
        return new Response(
          JSON.stringify({
            token: tokenSecret,
            expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            permissions: { metadata: 'read', contents: 'read' },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/installation/repositories')) {
        discoveryCallCount += 1;
        const override = await options.onDiscoveryAttempt?.(discoveryCallCount, url);
        if (override) {
          return override;
        }
        const repos = getRepos();
        const rawBody = `{"total_count":${repos.length},"repositories":[${repos.map(buildRawRepoJsonItem).join(',')}]}`;
        return new Response(rawBody, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    return {
      fetchFn: fetchFn as unknown as typeof fetch & ReturnType<typeof vi.fn>,
      tokenSecret,
      getDiscoveryCalls: () => discoveryCallCount,
    };
  }

  afterAll(async () => {
    if (createdProjectIds.length > 0) {
      await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } });
    }
    if (createdWebhookDeliveryIds.length > 0) {
      await prisma.gitHubWebhookDelivery.deleteMany({
        where: { deliveryId: { in: createdWebhookDeliveryIds } },
      });
    }
    if (createdInstallationIds.length > 0) {
      await prisma.gitHubInstallation.deleteMany({
        where: { githubInstallationId: { in: createdInstallationIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.gitHubInstallation.deleteMany({
        where: { connectedByUserId: { in: createdUserIds } },
      });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  describe('Failure Classification & Retry Header Calculations', () => {
    it('classifies rate limits, 5xx, timeouts, connection errors, auth, authz, malformed responses, truncation, and persistence accurately', () => {
      const nowMs = Date.parse('2026-12-07T18:00:00.000Z');

      const rateLimit = classifyGitHubSyncError(
        new GitHubRateLimitError(undefined, 'GITHUB_RATE_LIMITED', { 'retry-after': '12' }),
        nowMs,
      );
      expect(rateLimit).toMatchObject({
        category: 'RATE_LIMITED',
        retryable: true,
        autoRetryable: true,
        retryAfterMs: 12_000,
      });

      const upstream503 = classifyGitHubSyncError(
        new GitHubApiError('Upstream unavailable', 503, 502, [], {}, {
          failureCategory: 'UPSTREAM_SERVER_ERROR',
        }),
        nowMs,
      );
      expect(upstream503).toMatchObject({
        category: 'UPSTREAM_SERVER_ERROR',
        retryable: true,
        autoRetryable: true,
      });

      const timeout = classifyGitHubSyncError(
        new GitHubApiError('Timeout', 502, 502, [], undefined, {
          failureCategory: 'NETWORK_TIMEOUT',
        }),
      );
      expect(timeout).toMatchObject({
        category: 'NETWORK_TIMEOUT',
        retryable: true,
        autoRetryable: true,
      });

      const connection = classifyGitHubSyncError(
        new GitHubApiError('Connection reset', 502, 502, [], undefined, {
          failureCategory: 'CONNECTION_FAILED',
        }),
      );
      expect(connection).toMatchObject({
        category: 'CONNECTION_FAILED',
        retryable: true,
        autoRetryable: true,
      });

      const auth401 = classifyGitHubSyncError(
        new GitHubApiError('Bad creds', 401, 502, [], undefined, {
          failureCategory: 'AUTHENTICATION_FAILED',
        }),
      );
      expect(auth401).toMatchObject({
        category: 'AUTHENTICATION_FAILED',
        retryable: false,
        autoRetryable: false,
      });

      const authz403 = classifyGitHubSyncError(
        new GitHubApiError('Forbidden', 403, 502, [], undefined, {
          failureCategory: 'AUTHORIZATION_FAILED',
        }),
      );
      expect(authz403).toMatchObject({
        category: 'AUTHORIZATION_FAILED',
        retryable: false,
        autoRetryable: false,
      });

      const invalidResp = classifyGitHubSyncError(
        new GitHubApiError('Bad JSON', 200, 502, [], undefined, {
          failureCategory: 'INVALID_UPSTREAM_RESPONSE',
        }),
      );
      expect(invalidResp).toMatchObject({
        category: 'INVALID_UPSTREAM_RESPONSE',
        retryable: false,
        autoRetryable: false,
      });

      const truncated = classifyGitHubSyncError(
        new GitHubApiError('Truncated', 502, 502, [], undefined, {
          failureCategory: 'DISCOVERY_TRUNCATED',
        }),
      );
      expect(truncated).toMatchObject({
        category: 'DISCOVERY_TRUNCATED',
        retryable: false,
        autoRetryable: false,
      });

      const persistence = classifyGitHubSyncError(new Error('DB connection lost'));
      expect(persistence).toMatchObject({
        category: 'PERSISTENCE_FAILED',
        retryable: true,
        autoRetryable: false,
      });

      // Backoff calculation, jitter cap, and Retry-After / x-ratelimit-reset parsing
      expect(parseGitHubRetryDelayMs({ 'retry-after': '3' }, nowMs)).toBe(3000);
      expect(
        parseGitHubRetryDelayMs(
          { 'x-ratelimit-reset': String(Math.floor((nowMs + 45_000) / 1000)) },
          nowMs,
        ),
      ).toBe(45_000);

      const d1 = computeSyncRetryDelayMs({
        classified: upstream503,
        attempt: 1,
        baseDelayMs: 100,
        maxDelayMs: 500,
        maxRetryAfterWaitMs: 1000,
        randomFn: () => 0,
      });
      const d2 = computeSyncRetryDelayMs({
        classified: upstream503,
        attempt: 2,
        baseDelayMs: 100,
        maxDelayMs: 500,
        maxRetryAfterWaitMs: 1000,
        randomFn: () => 1,
      });
      const d3 = computeSyncRetryDelayMs({
        classified: upstream503,
        attempt: 3,
        baseDelayMs: 100,
        maxDelayMs: 500,
        maxRetryAfterWaitMs: 1000,
        randomFn: () => 1,
      });
      expect(d1).toBe(50);
      expect(d2).toBe(200);
      expect(d3).toBe(400);

      // Rate-limit delay exceeding request wait budget aborts auto-retry
      expect(
        computeSyncRetryDelayMs({
          classified: rateLimit,
          attempt: 1,
          baseDelayMs: 100,
          maxDelayMs: 500,
          maxRetryAfterWaitMs: 2000,
          randomFn: () => 0.5,
        }),
      ).toBeNull();
    });
  });

  describe('Transient Retries, Permanent Failures, Rate-Limit Handling & Exponential Backoff', () => {
    it('retries eligible transient failures (5xx, timeout, connection, short Retry-After), recovers cleanly, and enforces retry cap', async () => {
      const owner = await registerUser('rel-retry-owner');
      const project = await createProject(owner.accessToken, 'Retry Recovery Project');
      const inst = await seedInstallation({ userId: owner.id });
      const repoId = '9007199254743001';

      let mode:
        | 'normal'
        | '503_then_recover'
        | 'timeout_then_recover'
        | 'short_ratelimit_recover'
        | 'always_500'
        | 'long_ratelimit' = 'normal';
      let transientCounter = 0;

      const { fetchFn, tokenSecret } = createDiscoveryMock(
        () => [
          {
            id: repoId,
            name: 'recovered-repo',
            defaultBranch: mode === 'normal' ? 'main' : 'release',
            description: 'Healthy metadata snapshot',
          },
        ],
        {
          onDiscoveryAttempt: () => {
            transientCounter += 1;
            if (mode === '503_then_recover' && transientCounter < 3) {
              return new Response(
                JSON.stringify({ message: `Upstream busy Bearer ${tokenSecret}` }),
                { status: 503, headers: { 'content-type': 'application/json' } },
              );
            }
            if (mode === 'timeout_then_recover' && transientCounter === 1) {
              const err = new Error('Simulated request timeout');
              err.name = 'TimeoutError';
              return Promise.reject(err);
            }
            if (mode === 'short_ratelimit_recover' && transientCounter === 1) {
              return new Response(JSON.stringify({ message: 'Rate limited briefly' }), {
                status: 429,
                headers: { 'content-type': 'application/json', 'retry-after': '0' },
              });
            }
            if (mode === 'always_500') {
              return new Response(
                JSON.stringify({ message: `RAW_500_SECRET ${tokenSecret}` }),
                { status: 500, headers: { 'content-type': 'application/json' } },
              );
            }
            if (mode === 'long_ratelimit') {
              return new Response(JSON.stringify({ message: 'Cooldown active' }), {
                status: 429,
                headers: { 'content-type': 'application/json', 'retry-after': '120' },
              });
            }
            return undefined;
          },
        },
      );

      const delays: number[] = [];
      const { app } = buildReliableApp(fetchFn, {
        maxAttempts: 3,
        baseDelayMs: 10,
        maxDelayMs: 40,
        maxRetryAfterWaitMs: 50,
        randomFn: () => 0.5,
        sleepFn: async (ms) => {
          delays.push(ms);
          await Promise.resolve();
        },
      });

      // 1. Initial selection starts as NEVER_SYNCED
      const initial = await linkAndSelect({
        app,
        projectId: project.id,
        token: owner.accessToken,
        installationId: inst.githubInstallationId,
        repositoryId: repoId,
      });
      expect(projectGitHubRepositoryConnectionDtoSchema.safeParse(initial).success).toBe(true);
      expect(initial.sync).toEqual({
        state: 'NEVER_SYNCED',
        lastAttemptAt: null,
        lastSuccessfulAt: null,
        lastFailedAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
        retryable: false,
        attemptCount: 0,
      });

      // 2. Two 503 responses followed by success on 3rd attempt -> backoff delays recorded & SUCCEEDED
      mode = '503_then_recover';
      transientCounter = 0;
      delays.length = 0;

      const warnSpy = vi.spyOn(logger, 'warn');
      const infoSpy = vi.spyOn(logger, 'info');
      try {
        const recoverRes = await request(app)
          .post(`/api/v1/projects/${project.id}/github/repository/sync`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(recoverRes.status).toBe(200);
        const recoverBody = (
          recoverRes.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>
        ).data;
        expect(projectGitHubRepositorySyncResponseDtoSchema.safeParse(recoverBody).success).toBe(
          true,
        );
        expect(recoverBody.sync).toMatchObject({
          state: 'SUCCEEDED',
          lastErrorCode: null,
          lastErrorMessage: null,
          retryable: false,
          attemptCount: 3,
        });
        expect(recoverBody.sync.lastSuccessfulAt).toBeTruthy();
        expect(delays).toHaveLength(2);
        expect(delays[1]!).toBeGreaterThan(delays[0]!);
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(tokenSecret);
        expect(JSON.stringify(infoSpy.mock.calls)).not.toContain(tokenSecret);
      } finally {
        warnSpy.mockRestore();
        infoSpy.mockRestore();
      }

      // 3. Network timeout recovers cleanly on 2nd attempt
      mode = 'timeout_then_recover';
      transientCounter = 0;
      const timeoutRecoverRes = await request(app)
        .post(`/api/v1/projects/${project.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(timeoutRecoverRes.status).toBe(200);
      expect(
        (timeoutRecoverRes.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data
          .sync.attemptCount,
      ).toBe(2);

      // 4. Short Retry-After recovers cleanly on 2nd attempt
      mode = 'short_ratelimit_recover';
      transientCounter = 0;
      const shortRateRes = await request(app)
        .post(`/api/v1/projects/${project.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(shortRateRes.status).toBe(200);
      expect(
        (shortRateRes.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data
          .sync.attemptCount,
      ).toBe(2);

      const getBeforeFail = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      const beforeFailData = (
        getBeforeFail.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>
      ).data;
      const preservedSuccessAt = beforeFailData.sync!.lastSuccessfulAt;

      // 5. Persistent 500 stops at 3 attempts, preserves last successful snapshot + ACTIVE status, marks retryable
      mode = 'always_500';
      transientCounter = 0;
      const fail500Res = await request(app)
        .post(`/api/v1/projects/${project.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(fail500Res.status).toBe(502);
      expect(transientCounter).toBe(3);
      expect(JSON.stringify(fail500Res.body)).not.toContain('RAW_500_SECRET');
      expect(JSON.stringify(fail500Res.body)).not.toContain(tokenSecret);

      const getAfter500 = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      const after500Data = (
        getAfter500.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>
      ).data;
      expect(after500Data.repository?.syncStatus).toBe('ACTIVE');
      expect(after500Data.repository?.name).toBe('recovered-repo');
      expect(after500Data.sync).toMatchObject({
        state: 'FAILED',
        lastSuccessfulAt: preservedSuccessAt,
        lastErrorCode: 'UPSTREAM_SERVER_ERROR',
        retryable: true,
        attemptCount: 3,
      });
      expect(after500Data.sync?.lastFailedAt).toBeTruthy();

      // 6. Long Retry-After (120s > budget) does NOT retry storm; executes 1 attempt and marks retryable RATE_LIMITED
      mode = 'long_ratelimit';
      transientCounter = 0;
      const longRateRes = await request(app)
        .post(`/api/v1/projects/${project.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(longRateRes.status).toBe(429);
      expect(transientCounter).toBe(1);

      const getAfterRate = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(
        (getAfterRate.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data.sync,
      ).toMatchObject({
        state: 'FAILED',
        lastSuccessfulAt: preservedSuccessAt,
        lastErrorCode: 'RATE_LIMITED',
        retryable: true,
        attemptCount: 1,
      });
    });

    it('never retries permanent auth, authorization, malformed upstream, or truncated failures and leaves zero duplicate rows', async () => {
      const owner = await registerUser('rel-perm-owner');
      const project = await createProject(owner.accessToken, 'Permanent Failure Project');
      const inst = await seedInstallation({ userId: owner.id });
      const repoId = '9007199254743002';

      let failureMode: 'none' | '401' | '403' | 'bad_json' | 'truncated' = 'none';
      let discoveryCalls = 0;

      const { fetchFn, tokenSecret } = createDiscoveryMock(
        () => [{ id: repoId, name: 'perm-repo', defaultBranch: 'main' }],
        {
          onDiscoveryAttempt: () => {
            discoveryCalls += 1;
            if (failureMode === '401') {
              return new Response(JSON.stringify({ message: `Invalid token ${tokenSecret}` }), {
                status: 401,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (failureMode === '403') {
              return new Response(
                JSON.stringify({ message: 'Resource access denied by repository policy' }),
                {
                  status: 403,
                  headers: { 'content-type': 'application/json' },
                },
              );
            }
            if (failureMode === 'bad_json') {
              return new Response(JSON.stringify({ unexpected: 'schema' }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (failureMode === 'truncated') {
              return new Response(
                JSON.stringify({
                  total_count: 500,
                  repositories: [
                    JSON.parse(
                      buildRawRepoJsonItem({ id: '9007199254743999', name: 'other-repo' }),
                    ),
                  ],
                }),
                {
                  status: 200,
                  headers: {
                    'content-type': 'application/json',
                    link: '<https://api.github.com/installation/repositories?page=2>; rel="next"',
                  },
                },
              );
            }
            return undefined;
          },
        },
      );

      const integration = createGitHubIntegration(githubEnv, {
        stateStore: new InMemoryOAuthStateStore(false),
        apiClient: new FetchGitHubApiClient({ fetchFn }),
        discoveryOptions: { maxUpstreamPages: 1, upstreamPerPage: 1 },
        syncRetryOptions: fastRetryOptions,
      });
      const repoService = createProjectGitHubRepositoryService({
        repositoryDiscoveryService: integration.repositoryDiscoveryService,
        retryOptions: fastRetryOptions,
      });
      const app = createApp({
        gitHubInstallationService: integration.installationService,
        gitHubWebhookService: integration.webhookService,
        gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
        projectGitHubRepositoryService: repoService,
      });

      await linkAndSelect({
        app,
        projectId: project.id,
        token: owner.accessToken,
        installationId: inst.githubInstallationId,
        repositoryId: repoId,
      });

      const cases: Array<{
        mode: '401' | '403' | 'bad_json' | 'truncated';
        expectedCode: string;
      }> = [
        { mode: '401', expectedCode: 'AUTHENTICATION_FAILED' },
        { mode: '403', expectedCode: 'AUTHORIZATION_FAILED' },
        { mode: 'bad_json', expectedCode: 'INVALID_UPSTREAM_RESPONSE' },
        { mode: 'truncated', expectedCode: 'DISCOVERY_TRUNCATED' },
      ];

      for (const tc of cases) {
        failureMode = tc.mode;
        discoveryCalls = 0;
        const res = await request(app)
          .post(`/api/v1/projects/${project.id}/github/repository/sync`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(res.status).toBe(502);
        expect(discoveryCalls).toBe(1);

        const getRes = await request(app)
          .get(`/api/v1/projects/${project.id}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        const data = (getRes.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data;
        expect(data.repository?.syncStatus).toBe('ACTIVE');
        expect(data.sync).toMatchObject({
          state: 'FAILED',
          lastErrorCode: tc.expectedCode,
          retryable: false,
          attemptCount: 1,
        });
      }

      const rows = await prisma.projectGitHubRepository.findMany({
        where: { projectId: project.id },
      });
      expect(rows).toHaveLength(1);
    });
  });

  describe('Concurrency, Single-Flight Coalescing, In-Progress State & Lifecycle Invariants', () => {
    it('exposes IN_PROGRESS while syncing, coalesces concurrent duplicate requests, and protects against unlink, replacement, inactive installation, newer sync, and DELETED state', async () => {
      const owner = await registerUser('rel-conc-owner');
      const projectCoalesce = await createProject(owner.accessToken, 'Coalesce Sync Project');
      const projectStale = await createProject(owner.accessToken, 'Stale Retry Race Project');
      const projectDeleted = await createProject(owner.accessToken, 'Deleted Retry Race Project');
      const projectInactive = await createProject(owner.accessToken, 'Inactive Race Project');
      const projectReplace = await createProject(owner.accessToken, 'Replace Race Project');
      const projectUnlink = await createProject(owner.accessToken, 'Unlink Race Project');

      const inst = await seedInstallation({ userId: owner.id });
      const instDeleted = await seedInstallation({ userId: owner.id });
      const instInactive = await seedInstallation({ userId: owner.id });
      const repoA = '9007199254743101';
      const repoB = '9007199254743102';

      let discoveryCalls = 0;
      let currentName = 'initial-rel-repo';
      let onDiscoveryHook: ((call: number) => Promise<Response | undefined>) | null = null;

      const { fetchFn } = createDiscoveryMock(
        () => [
          { id: repoA, name: currentName, defaultBranch: 'main' },
          { id: repoB, name: 'replacement-repo', defaultBranch: 'main' },
        ],
        {
          onDiscoveryAttempt: async (call) => {
            discoveryCalls += 1;
            if (onDiscoveryHook) {
              return onDiscoveryHook(call);
            }
            return undefined;
          },
        },
      );

      const { app } = buildReliableApp(fetchFn, {
        maxAttempts: 2,
        baseDelayMs: 5,
        maxDelayMs: 20,
        maxRetryAfterWaitMs: 20,
        sleepFn: async () => Promise.resolve(),
      });

      for (const proj of [
        projectCoalesce,
        projectStale,
        projectReplace,
        projectUnlink,
      ]) {
        await linkAndSelect({
          app,
          projectId: proj.id,
          token: owner.accessToken,
          installationId: inst.githubInstallationId,
          repositoryId: repoA,
        });
      }
      await linkAndSelect({
        app,
        projectId: projectDeleted.id,
        token: owner.accessToken,
        installationId: instDeleted.githubInstallationId,
        repositoryId: repoA,
      });
      await linkAndSelect({
        app,
        projectId: projectInactive.id,
        token: owner.accessToken,
        installationId: instInactive.githubInstallationId,
        repositoryId: repoA,
      });

      // 1. Single-flight coalescing + visible IN_PROGRESS state mid-flight
      discoveryCalls = 0;
      currentName = 'coalesced-v2';
      let signalDiscoveryStarted!: () => void;
      const discoveryStartedGate = new Promise<void>((resolve) => {
        signalDiscoveryStarted = resolve;
      });
      let releaseDiscoveryHttp!: () => void;
      const discoveryHoldGate = new Promise<void>((resolve) => {
        releaseDiscoveryHttp = resolve;
      });

      onDiscoveryHook = async () => {
        signalDiscoveryStarted();
        await discoveryHoldGate;
        return undefined;
      };

      const sync1 = request(app)
        .post(`/api/v1/projects/${projectCoalesce.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .then((res) => res);
      await discoveryStartedGate;

      const inspectDuringSync = await request(app)
        .get(`/api/v1/projects/${projectCoalesce.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      const sawInProgressState =
        (inspectDuringSync.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data
          .sync?.state === 'IN_PROGRESS';

      const sync2 = request(app)
        .post(`/api/v1/projects/${projectCoalesce.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .then((res) => res);

      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseDiscoveryHttp();

      const [res1, res2] = await Promise.all([sync1, sync2]);
      onDiscoveryHook = null;
      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      expect(sawInProgressState).toBe(true);
      expect(discoveryCalls).toBe(1);

      // 2. Retry blocked by newer webhook sync -> stale retry cannot overwrite webhook metadata
      let staleAttempt = 0;
      onDiscoveryHook = async () => {
        staleAttempt += 1;
        if (staleAttempt === 1) {
          // Newer webhook succeeds while manual sync is retrying
          currentName = 'webhook-newer-winner';
          onDiscoveryHook = null;
          const delId = `del-newer-${crypto.randomUUID()}`;
          createdWebhookDeliveryIds.push(delId);
          const payload = `{"action":"renamed","installation":{"id":${inst.githubInstallationId.toString()},"app_id":${TEST_APP_ID}},"repository":{"id":${repoA}}}`;
          const whRes = await request(app)
            .post('/api/v1/github/webhooks')
            .set('Content-Type', 'application/json')
            .set('X-GitHub-Event', 'repository')
            .set('X-GitHub-Delivery', delId)
            .set('X-Hub-Signature-256', signWebhookPayload(payload))
            .send(payload);
          expect(whRes.status).toBe(200);
          currentName = 'stale-manual-loser';
          return new Response(JSON.stringify({ message: 'Temp 503' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        return undefined;
      };

      const staleRes = await request(app)
        .post(`/api/v1/projects/${projectStale.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(staleRes.status).toBe(409);
      expect((staleRes.body as ApiErrorResponse).error.code).toBe('PROJECT_GITHUB_SYNC_STALE');
      const staleAfter = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectStale.id },
      });
      expect(staleAfter.name).toBe('webhook-newer-winner');
      expect(staleAfter.syncOperationState).toBe('SUCCEEDED');

      // 3. Repository deleted webhook -> remains DELETED, future sync rejected with 409
      const delHookId = `del-deleted-${crypto.randomUUID()}`;
      createdWebhookDeliveryIds.push(delHookId);
      const delPayload = `{"action":"deleted","installation":{"id":${instDeleted.githubInstallationId.toString()},"app_id":${TEST_APP_ID}},"repository":{"id":${repoA}}}`;
      await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'repository')
        .set('X-GitHub-Delivery', delHookId)
        .set('X-Hub-Signature-256', signWebhookPayload(delPayload))
        .send(delPayload)
        .expect(200);

      const syncDeletedRes = await request(app)
        .post(`/api/v1/projects/${projectDeleted.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(syncDeletedRes.status).toBe(409);
      expect((syncDeletedRes.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_REPOSITORY_DELETED',
      );
      expect(
        (
          await prisma.projectGitHubRepository.findUniqueOrThrow({
            where: { projectId: projectDeleted.id },
          })
        ).syncStatus,
      ).toBe('DELETED');

      // 4. Repository replaced during retry -> repo B preserved
      onDiscoveryHook = async () => {
        onDiscoveryHook = null;
        await request(app)
          .put(`/api/v1/projects/${projectReplace.id}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ repositoryId: repoB })
          .expect(200);
        return undefined;
      };
      const repSyncRes = await request(app)
        .post(`/api/v1/projects/${projectReplace.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(repSyncRes.status).toBe(409);
      expect((repSyncRes.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_REPOSITORY_CHANGED',
      );
      const replacedRow = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectReplace.id },
      });
      expect(replacedRow.githubRepositoryId).toBe(BigInt(repoB));
      expect(replacedRow.syncOperationState).toBe('NEVER_SYNCED');

      // 5. Unlink during retry -> selection stays deleted
      onDiscoveryHook = async () => {
        onDiscoveryHook = null;
        await request(app)
          .delete(`/api/v1/projects/${projectUnlink.id}/github/installation`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .expect(200);
        return undefined;
      };
      const unlinkSyncRes = await request(app)
        .post(`/api/v1/projects/${projectUnlink.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(unlinkSyncRes.status).toBe(409);
      expect(
        await prisma.projectGitHubRepository.findUnique({ where: { projectId: projectUnlink.id } }),
      ).toBeNull();

      // 6. Local disconnect mid-retry -> transitions IN_PROGRESS -> FAILED (INSTALLATION_INACTIVE, retryable=false) and preserves INSTALLATION_INACTIVE
      onDiscoveryHook = async () => {
        onDiscoveryHook = null;
        await request(app)
          .delete(`/api/v1/github/installations/${instInactive.githubInstallationId.toString()}`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .expect(200);
        return undefined;
      };
      const discSyncRes = await request(app)
        .post(`/api/v1/projects/${projectInactive.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(discSyncRes.status).toBe(409);
      expect((discSyncRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_ACTIVE',
      );
      const inactiveAfter = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectInactive.id },
      });
      expect(inactiveAfter.syncStatus).toBe('INSTALLATION_INACTIVE');
      expect(inactiveAfter.syncOperationState).toBe('FAILED');
      expect(inactiveAfter.lastSyncErrorCode).toBe('INSTALLATION_INACTIVE');
      expect(inactiveAfter.syncRetryable).toBe(false);
    });

    it('records webhook sync failures safely without consuming delivery ID and recovers cleanly on webhook redelivery without duplicate logging', async () => {
      const owner = await registerUser('rel-wh-owner');
      const project = await createProject(owner.accessToken, 'Webhook Sync Reliability Project');
      const inst = await seedInstallation({ userId: owner.id });
      const repoId = '9007199254743201';

      let webhookAttempts = 0;
      let failWebhookUpstream = false;

      const { fetchFn, tokenSecret } = createDiscoveryMock(
        () => [{ id: repoId, name: 'webhook-recovered-repo', defaultBranch: 'main' }],
        {
          onDiscoveryAttempt: () => {
            webhookAttempts += 1;
            if (failWebhookUpstream) {
              return new Response(
                JSON.stringify({ message: `WH_SENSITIVE ${tokenSecret}` }),
                { status: 503, headers: { 'content-type': 'application/json' } },
              );
            }
            return undefined;
          },
        },
      );

      const { app } = buildReliableApp(fetchFn, {
        maxAttempts: 2,
        baseDelayMs: 5,
        maxDelayMs: 20,
        maxRetryAfterWaitMs: 20,
        sleepFn: async () => Promise.resolve(),
      });

      await linkAndSelect({
        app,
        projectId: project.id,
        token: owner.accessToken,
        installationId: inst.githubInstallationId,
        repositoryId: repoId,
      });

      failWebhookUpstream = true;

      const deliveryId = `del-wh-rel-${crypto.randomUUID()}`;
      createdWebhookDeliveryIds.push(deliveryId);
      const payload = `{"action":"renamed","installation":{"id":${inst.githubInstallationId.toString()},"app_id":${TEST_APP_ID}},"repository":{"id":${repoId}}}`;

      // Exhaust webhook retries -> delivery NOT persisted, failure recorded safely
      webhookAttempts = 0;
      const failRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'repository')
        .set('X-GitHub-Delivery', deliveryId)
        .set('X-Hub-Signature-256', signWebhookPayload(payload))
        .send(payload);
      expect(failRes.status).toBe(502);
      expect(webhookAttempts).toBe(2);
      expect(await prisma.gitHubWebhookDelivery.findUnique({ where: { deliveryId } })).toBeNull();

      const failedRow = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: project.id },
      });
      expect(failedRow.syncStatus).toBe('ACTIVE');
      expect(failedRow.syncOperationState).toBe('FAILED');
      expect(failedRow.lastSyncErrorCode).toBe('UPSTREAM_SERVER_ERROR');
      expect(failedRow.syncRetryable).toBe(true);
      expect(failedRow.lastSyncAttemptCount).toBe(2);

      // GitHub redelivery succeeds -> SUCCEEDED & delivery persisted
      failWebhookUpstream = false;
      const okRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'repository')
        .set('X-GitHub-Delivery', deliveryId)
        .set('X-Hub-Signature-256', signWebhookPayload(payload))
        .send(payload);
      expect(okRes.status).toBe(200);
      expect((okRes.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status).toBe('processed');

      const recoveredRow = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: project.id },
      });
      expect(recoveredRow.name).toBe('webhook-recovered-repo');
      expect(recoveredRow.syncOperationState).toBe('SUCCEEDED');
      expect(recoveredRow.lastSyncErrorCode).toBeNull();
      expect(recoveredRow.syncRetryable).toBe(false);

      // Duplicate delivery emits zero sync/retry logs
      const warnSpy = vi.spyOn(logger, 'warn');
      const infoSpy = vi.spyOn(logger, 'info');
      try {
        const dupRes = await request(app)
          .post('/api/v1/github/webhooks')
          .set('Content-Type', 'application/json')
          .set('X-GitHub-Event', 'repository')
          .set('X-GitHub-Delivery', deliveryId)
          .set('X-Hub-Signature-256', signWebhookPayload(payload))
          .send(payload);
        expect(dupRes.status).toBe(200);
        expect((dupRes.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status).toBe(
          'deduplicated',
        );
        expect(warnSpy).not.toHaveBeenCalled();
        const syncInfoLogs = infoSpy.mock.calls.filter(
          (call) =>
            typeof call[0] === 'object' &&
            call[0] !== null &&
            'syncSource' in call[0],
        );
        expect(syncInfoLogs).toHaveLength(0);
      } finally {
        warnSpy.mockRestore();
        infoSpy.mockRestore();
      }
    });
  });

  describe('Abandoned IN_PROGRESS Recovery & Cross-Process Lease Safety', () => {
    it('recovers abandoned IN_PROGRESS operations safely after stale threshold without recovering active leases prematurely', async () => {
      const owner = await registerUser('rel-abandoned-owner');
      const project = await createProject(owner.accessToken, 'Abandoned Sync Recovery Project');
      const inst = await seedInstallation({ userId: owner.id });
      const repoId = '9007199254743301';

      let currentNowMs = Date.parse('2026-12-07T19:00:00.000Z');
      const { fetchFn } = createDiscoveryMock(() => [
        { id: repoId, name: 'stable-repo', defaultBranch: 'main', description: 'Preserved snapshot' },
      ]);
      const integration = createGitHubIntegration(githubEnv, {
        stateStore: new InMemoryOAuthStateStore(false),
        apiClient: new FetchGitHubApiClient({ fetchFn }),
        syncRetryOptions: fastRetryOptions,
      });
      const repoService = createProjectGitHubRepositoryService({
        repositoryDiscoveryService: integration.repositoryDiscoveryService,
        retryOptions: fastRetryOptions,
        staleInProgressThresholdMs: 60_000,
        nowFn: () => currentNowMs,
      });
      const app = createApp({
        gitHubInstallationService: integration.installationService,
        gitHubWebhookService: integration.webhookService,
        gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
        projectGitHubRepositoryService: repoService,
      });

      await linkAndSelect({
        app,
        projectId: project.id,
        token: owner.accessToken,
        installationId: inst.githubInstallationId,
        repositoryId: repoId,
      });

      // Establish a last successful snapshot first
      const firstSyncRes = await request(app)
        .post(`/api/v1/projects/${project.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(firstSyncRes.status).toBe(200);
      const beforeAbandoned = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: project.id },
      });

      // Simulate a crashed API process leaving a fresh IN_PROGRESS lease
      const abandonedOpId = crypto.randomUUID();
      await prisma.projectGitHubRepository.update({
        where: { projectId: project.id },
        data: {
          syncOperationState: 'IN_PROGRESS',
          syncOperationId: abandonedOpId,
          lastSyncAttemptAt: new Date(currentNowMs - 10_000),
          lastSyncAttemptCount: 0,
        },
      });

      // 1. Fresh lease (< 60_000ms) is NOT prematurely recovered
      const activeGet = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(activeGet.status).toBe(200);
      expect(
        (activeGet.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data.sync,
      ).toMatchObject({
        state: 'IN_PROGRESS',
        retryable: false,
      });

      // 2. Once stale threshold elapses (>= 60_000ms), GET recovers abandoned operation safely
      currentNowMs += 55_000; // now 65_000ms old
      const recoveredGet = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(recoveredGet.status).toBe(200);
      const recoveredDto = (
        recoveredGet.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>
      ).data;
      expect(recoveredDto.repository?.syncStatus).toBe('ACTIVE');
      expect(recoveredDto.repository?.name).toBe('stable-repo');
      expect(recoveredDto.sync).toMatchObject({
        state: 'FAILED',
        lastErrorCode: 'SYNC_INTERRUPTED',
        retryable: true,
        lastSuccessfulAt: beforeAbandoned.lastSyncSucceededAt?.toISOString(),
      });

      const afterRecoverDb = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: project.id },
      });
      expect(afterRecoverDb.syncOperationId).toBeNull();
      expect(afterRecoverDb.lastSyncedAt.getTime()).toBe(beforeAbandoned.lastSyncedAt.getTime());

      // 3. After abandoned recovery, a manual retry recovers cleanly to SUCCEEDED
      const retryAfterRecover = await request(app)
        .post(`/api/v1/projects/${project.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(retryAfterRecover.status).toBe(200);
      expect(
        (retryAfterRecover.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data
          .sync.state,
      ).toBe('SUCCEEDED');
    });

    it('protects stale recovery against concurrent success, unlink, replacement, and handles cross-process synchronization safely', async () => {
      const owner = await registerUser('rel-xproc-owner');
      const projectXProc = await createProject(owner.accessToken, 'Cross Process Sync Project');
      const projectUnlinkRec = await createProject(owner.accessToken, 'Unlink Before Recovery');
      const projectReplaceRec = await createProject(owner.accessToken, 'Replace Before Recovery');
      const inst = await seedInstallation({ userId: owner.id });
      const repoA = '9007199254743401';
      const repoB = '9007199254743402';

      let currentNowMs = Date.parse('2026-12-07T19:10:00.000Z');
      let repoAName = 'proc-initial';
      let pauseProcessAHook: (() => Promise<Response | undefined>) | null = null;

      const { fetchFn } = createDiscoveryMock(
        () => [
          { id: repoA, name: repoAName, defaultBranch: 'main' },
          { id: repoB, name: 'replacement-repo-b', defaultBranch: 'main' },
        ],
        {
          onDiscoveryAttempt: async () => {
            if (pauseProcessAHook) {
              return pauseProcessAHook();
            }
            return undefined;
          },
        },
      );

      const integration = createGitHubIntegration(githubEnv, {
        stateStore: new InMemoryOAuthStateStore(false),
        apiClient: new FetchGitHubApiClient({ fetchFn }),
        syncRetryOptions: fastRetryOptions,
      });

      // Two completely separate service instances (simulating two independent API server processes)
      const serviceProcessA = createProjectGitHubRepositoryService({
        repositoryDiscoveryService: integration.repositoryDiscoveryService,
        retryOptions: { ...fastRetryOptions, maxAttempts: 1 },
        staleInProgressThresholdMs: 30_000,
        nowFn: () => currentNowMs,
      });
      const serviceProcessB = createProjectGitHubRepositoryService({
        repositoryDiscoveryService: integration.repositoryDiscoveryService,
        retryOptions: { ...fastRetryOptions, maxAttempts: 1 },
        staleInProgressThresholdMs: 30_000,
        nowFn: () => currentNowMs,
      });

      const appA = createApp({
        gitHubInstallationService: integration.installationService,
        gitHubWebhookService: integration.webhookService,
        gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
        projectGitHubRepositoryService: serviceProcessA,
      });
      const appB = createApp({
        gitHubInstallationService: integration.installationService,
        gitHubWebhookService: integration.webhookService,
        gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
        projectGitHubRepositoryService: serviceProcessB,
      });

      for (const proj of [projectXProc, projectUnlinkRec, projectReplaceRec]) {
        await linkAndSelect({
          app: appA,
          projectId: proj.id,
          token: owner.accessToken,
          installationId: inst.githubInstallationId,
          repositoryId: repoA,
        });
      }

      // 1. Cross-process active lease: Process B rejects with 409 PROJECT_GITHUB_SYNC_IN_PROGRESS without disrupting Process A
      let signalAStarted!: () => void;
      const gateAStarted = new Promise<void>((resolve) => {
        signalAStarted = resolve;
      });
      let releaseA!: () => void;
      const gateARelease = new Promise<void>((resolve) => {
        releaseA = resolve;
      });

      repoAName = 'proc-a-active-winner';
      pauseProcessAHook = async () => {
        signalAStarted();
        await gateARelease;
        return undefined;
      };

      const callsBeforeXProc = fetchFn.mock.calls.length;
      const procAPromise = request(appA)
        .post(`/api/v1/projects/${projectXProc.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .then((r) => r);

      await gateAStarted;

      // Process B cannot hijack Process A's fresh lease or invoke GitHub API
      const procBBlocked = await request(appB)
        .post(`/api/v1/projects/${projectXProc.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(procBBlocked.status).toBe(409);
      expect((procBBlocked.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_SYNC_IN_PROGRESS',
      );
      // Only Process A made GitHub calls (token + discovery); Process B made 0 extra calls
      expect(fetchFn.mock.calls.length).toBe(callsBeforeXProc + 2);

      pauseProcessAHook = null;
      releaseA();
      const procADone = await procAPromise;
      expect(procADone.status).toBe(200);
      expect(
        (await prisma.projectGitHubRepository.findUniqueOrThrow({ where: { projectId: projectXProc.id } }))
          .name,
      ).toBe('proc-a-active-winner');

      // 2. Hung Process A stalls beyond lease threshold; Process B reclaims lease, succeeds,
      //    and hung Process A cannot overwrite Process B via persist OR failure recording
      let signalA2Started!: () => void;
      const gateA2Started = new Promise<void>((resolve) => {
        signalA2Started = resolve;
      });
      let releaseA2!: () => void;
      const gateA2Release = new Promise<void>((resolve) => {
        releaseA2 = resolve;
      });

      pauseProcessAHook = async () => {
        signalA2Started();
        await gateA2Release;
        return new Response(JSON.stringify({ message: 'Hung Process A failed late' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      };

      const hungProcAPromise = request(appA)
        .post(`/api/v1/projects/${projectXProc.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .then((r) => r);

      await gateA2Started;

      // Advance clock past 30s lease so Process B reclaims and completes with 'proc-b-reclaim-winner'
      currentNowMs += 35_000;
      pauseProcessAHook = null;
      repoAName = 'proc-b-reclaim-winner';

      const procBReclaim = await request(appB)
        .post(`/api/v1/projects/${projectXProc.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(procBReclaim.status).toBe(200);

      // Now let hung Process A wake up and fail
      releaseA2();
      const hungProcARes = await hungProcAPromise;
      expect(hungProcARes.status).toBe(502);

      // Process B's newer SUCCEEDED metadata & state must remain untouched!
      const afterRaceRow = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectXProc.id },
      });
      expect(afterRaceRow.name).toBe('proc-b-reclaim-winner');
      expect(afterRaceRow.syncOperationState).toBe('SUCCEEDED');
      expect(afterRaceRow.syncOperationId).toBeNull();

      // Calling direct stale recovery with old lease token/timestamp cannot overwrite newer SUCCEEDED
      const noopRec = await projectGitHubRepositoryRepository.recoverAbandonedSyncIfStaleSafely({
        projectId: projectXProc.id,
        expectedRepoRowId: afterRaceRow.id,
        expectedSyncOperationId: crypto.randomUUID(),
        expectedLastSyncedAtMs: afterRaceRow.lastSyncedAt.getTime() - 1000,
        staleThresholdMs: 30_000,
        nowFn: () => currentNowMs + 60_000,
      });
      expect(noopRec).toBeNull();
      expect(
        (await prisma.projectGitHubRepository.findUniqueOrThrow({ where: { projectId: projectXProc.id } }))
          .syncOperationState,
      ).toBe('SUCCEEDED');

      // 3. Stale recovery after unlink or replacement is a strict no-op
      const unlinkBefore = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectUnlinkRec.id },
      });
      await request(appA)
        .delete(`/api/v1/projects/${projectUnlinkRec.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      const recAfterUnlink = await projectGitHubRepositoryRepository.recoverAbandonedSyncIfStaleSafely({
        projectId: projectUnlinkRec.id,
        expectedRepoRowId: unlinkBefore.id,
        expectedSyncOperationId: unlinkBefore.syncOperationId,
        expectedLastSyncedAtMs: unlinkBefore.lastSyncedAt.getTime(),
        staleThresholdMs: 0,
      });
      expect(recAfterUnlink).toBeNull();
      expect(
        await prisma.projectGitHubRepository.findUnique({ where: { projectId: projectUnlinkRec.id } }),
      ).toBeNull();

      // Replacement before recovery: row becomes Repo B with NEVER_SYNCED; old stale recovery does nothing
      const replaceBefore = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectReplaceRec.id },
      });
      const oldOpId = crypto.randomUUID();
      await prisma.projectGitHubRepository.update({
        where: { projectId: projectReplaceRec.id },
        data: {
          syncOperationState: 'IN_PROGRESS',
          syncOperationId: oldOpId,
          lastSyncAttemptAt: new Date(currentNowMs - 60_000),
        },
      });
      await request(appA)
        .put(`/api/v1/projects/${projectReplaceRec.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repoB })
        .expect(200);
      const recAfterReplace = await projectGitHubRepositoryRepository.recoverAbandonedSyncIfStaleSafely({
        projectId: projectReplaceRec.id,
        expectedRepoRowId: replaceBefore.id,
        expectedSyncOperationId: oldOpId,
        expectedLastSyncedAtMs: replaceBefore.lastSyncedAt.getTime(),
        staleThresholdMs: 30_000,
        nowFn: () => currentNowMs + 60_000,
      });
      expect(recAfterReplace).toBeNull();
      const replacedFinal = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectReplaceRec.id },
      });
      expect(replacedFinal.githubRepositoryId).toBe(BigInt(repoB));
      expect(replacedFinal.syncOperationState).toBe('NEVER_SYNCED');
    });

    it('bounds slow multi-page sync below the 120s stale lease threshold and prevents premature reclaim or late success overwrite', async () => {
      const owner = await registerUser('rel-deadline-owner');
      const projectSlow = await createProject(owner.accessToken, 'Slow Multi-Page Sync Project');
      const projectDeadline = await createProject(owner.accessToken, 'Bounded Deadline Project');
      const projectLateSuccess = await createProject(owner.accessToken, 'Late Success Reclaim Project');
      const inst = await seedInstallation({ userId: owner.id });

      const targetRepoId = '9007199254743501';
      const fillerRepoId = '9007199254743599';
      let currentNowMs = Date.parse('2026-12-07T20:00:00.000Z');
      let scenario:
        | 'single_page_fast'
        | 'slow_5pages_ok'
        | 'too_many_slow_pages'
        | 'late_success_race' = 'single_page_fast';
      let slowName = 'slow-target-repo';
      let signalSlowPage3!: () => void;
      const slowPage3Reached = new Promise<void>((resolve) => {
        signalSlowPage3 = resolve;
      });
      let releaseSlowPage3!: () => void;
      const slowPage3Hold = new Promise<void>((resolve) => {
        releaseSlowPage3 = resolve;
      });

      let signalLatePaused!: () => void;
      const latePausedReached = new Promise<void>((resolve) => {
        signalLatePaused = resolve;
      });
      let releaseLateSuccess!: () => void;
      const lateSuccessHold = new Promise<void>((resolve) => {
        releaseLateSuccess = resolve;
      });

      const fetchFn = vi.fn(async (input: string | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/access_tokens')) {
          return new Response(
            JSON.stringify({
              token: `ghs_deadline_${crypto.randomBytes(8).toString('hex')}`,
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
              permissions: { metadata: 'read' },
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }

        if (url.includes('/installation/repositories')) {
          const parsedUrl = new URL(url);
          const page = Number(parsedUrl.searchParams.get('page') ?? '1');

          if (scenario === 'slow_5pages_ok') {
            // 5 pages * 15_000ms = 75_000ms total (< 90_000ms deadline and < 120_000ms lease threshold)
            currentNowMs += 15_000;
            if (page === 3) {
              signalSlowPage3();
              await slowPage3Hold;
            }
            if (page < 5) {
              return new Response(
                `{"total_count":5,"repositories":[${buildRawRepoJsonItem({ id: fillerRepoId, name: `filler-${page}` })}]}`,
                {
                  status: 200,
                  headers: {
                    'content-type': 'application/json',
                    link: `<https://api.github.com/installation/repositories?page=${page + 1}>; rel="next"`,
                  },
                },
              );
            }
            return new Response(
              `{"total_count":5,"repositories":[${buildRawRepoJsonItem({ id: targetRepoId, name: slowName })}]}`,
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }

          if (scenario === 'too_many_slow_pages') {
            // Each page takes 10_000ms on simulated clock across 20 pages -> deadline stops at 90_000ms
            currentNowMs += 10_000;
            return new Response(
              `{"total_count":20,"repositories":[${buildRawRepoJsonItem({ id: fillerRepoId, name: `slow-filler-${page}` })}]}`,
              {
                status: 200,
                headers: {
                  'content-type': 'application/json',
                  link: `<https://api.github.com/installation/repositories?page=${page + 1}>; rel="next"`,
                },
              },
            );
          }

          if (scenario === 'single_page_fast') {
            return new Response(
              `{"total_count":1,"repositories":[${buildRawRepoJsonItem({ id: targetRepoId, name: slowName })}]}`,
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }

          if (scenario === 'late_success_race') {
            const lateName = slowName;
            signalLatePaused();
            await lateSuccessHold;
            return new Response(
              `{"total_count":1,"repositories":[${buildRawRepoJsonItem({ id: targetRepoId, name: lateName })}]}`,
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }

          return new Response(
            `{"total_count":1,"repositories":[${buildRawRepoJsonItem({ id: targetRepoId, name: slowName })}]}`,
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

      const integration = createGitHubIntegration(githubEnv, {
        stateStore: new InMemoryOAuthStateStore(false),
        apiClient: new FetchGitHubApiClient({ fetchFn }),
        discoveryOptions: { maxUpstreamPages: 20, upstreamPerPage: 1 },
      });

      // Use production defaults: staleInProgressThresholdMs = 120_000, maxTotalDurationMs = 90_000
      const procA = createProjectGitHubRepositoryService({
        repositoryDiscoveryService: integration.repositoryDiscoveryService,
        retryOptions: {
          maxAttempts: 3,
          baseDelayMs: 5,
          maxDelayMs: 10,
          sleepFn: async () => Promise.resolve(),
        },
        nowFn: () => currentNowMs,
      });
      const procB = createProjectGitHubRepositoryService({
        repositoryDiscoveryService: integration.repositoryDiscoveryService,
        retryOptions: {
          maxAttempts: 3,
          baseDelayMs: 5,
          maxDelayMs: 10,
          sleepFn: async () => Promise.resolve(),
        },
        nowFn: () => currentNowMs,
      });

      const appA = createApp({
        gitHubInstallationService: integration.installationService,
        gitHubWebhookService: integration.webhookService,
        gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
        projectGitHubRepositoryService: procA,
      });
      const appB = createApp({
        gitHubInstallationService: integration.installationService,
        gitHubWebhookService: integration.webhookService,
        gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
        projectGitHubRepositoryService: procB,
      });

      // Seed projects when discovery returns targetRepoId immediately on page 1
      scenario = 'single_page_fast';
      slowName = 'seed-initial';
      for (const proj of [projectSlow, projectDeadline, projectLateSuccess]) {
        await request(appA)
          .put(`/api/v1/projects/${proj.id}/github/installation`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ installationId: inst.githubInstallationId.toString() })
          .expect(200);
        await request(appA)
          .put(`/api/v1/projects/${proj.id}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ repositoryId: targetRepoId })
          .expect(200);
      }
      scenario = 'slow_5pages_ok';

      // 1. Slow healthy 5-page sync (75_000ms total < 90_000ms deadline & < 120_000ms lease threshold):
      //    Cannot be reclaimed at +45_000ms by Process B or GET .../repository, and completes 200 SUCCEEDED
      slowName = 'slow-healthy-completed';
      const slowSyncPromise = request(appA)
        .post(`/api/v1/projects/${projectSlow.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .then((r) => r);

      await slowPage3Reached; // currentNowMs has advanced +45_000ms (still < 120_000ms!)
      const getMidFlight = await request(appB)
        .get(`/api/v1/projects/${projectSlow.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(getMidFlight.status).toBe(200);
      expect(
        (getMidFlight.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data.sync
          ?.state,
      ).toBe('IN_PROGRESS');

      const procBMidBlocked = await request(appB)
        .post(`/api/v1/projects/${projectSlow.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(procBMidBlocked.status).toBe(409);
      expect((procBMidBlocked.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_SYNC_IN_PROGRESS',
      );

      releaseSlowPage3();
      const slowDone = await slowSyncPromise;
      expect(slowDone.status).toBe(200);
      expect(
        (slowDone.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data
          .repository.name,
      ).toBe('slow-healthy-completed');

      // 2. Bounded 90s deadline prevents multi-page + retry duration from ever reaching 120s threshold
      scenario = 'too_many_slow_pages';
      const deadlineStartMs = currentNowMs;
      const deadlineRes = await request(appA)
        .post(`/api/v1/projects/${projectDeadline.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(deadlineRes.status).toBe(502);
      expect(currentNowMs - deadlineStartMs).toBeLessThan(120_000);
      const deadlineDb = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectDeadline.id },
      });
      expect(deadlineDb.syncOperationState).toBe('FAILED');
      expect(deadlineDb.lastSyncErrorCode).toBe('NETWORK_TIMEOUT');
      expect(deadlineDb.syncRetryable).toBe(true);
      expect(deadlineDb.syncOperationId).toBeNull();

      // 3. Reclaimed abandoned operation cannot be overwritten by original operation's late 200 success
      scenario = 'late_success_race';
      slowName = 'late-process-a-stale-name';
      const lateProcAPromise = request(appA)
        .post(`/api/v1/projects/${projectLateSuccess.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .then((r) => r);

      await latePausedReached;

      // Advance clock >= 120_000ms (abandoned threshold) so Process B reclaims and commits winner snapshot
      currentNowMs += 125_000;
      scenario = 'single_page_fast';
      slowName = 'proc-b-reclaim-200-winner';

      const procBWinRes = await request(appB)
        .post(`/api/v1/projects/${projectLateSuccess.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(procBWinRes.status).toBe(200);

      // Now let original Process A's in-flight request finish with a 200 response
      releaseLateSuccess();
      const lateProcARes = await lateProcAPromise;
      expect(lateProcARes.status).toBe(409);
      expect((lateProcARes.body as ApiErrorResponse).error.code).toBe('PROJECT_GITHUB_SYNC_STALE');

      const finalProtectedRow = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectLateSuccess.id },
      });
      expect(finalProtectedRow.name).toBe('proc-b-reclaim-200-winner');
      expect(finalProtectedRow.syncOperationState).toBe('SUCCEEDED');
      expect(finalProtectedRow.syncOperationId).toBeNull();
    });

    it('serializes delayed persistence against stale recovery via row locks without losing or overwriting newer state', async () => {
      const owner = await registerUser('rel-db-race-owner');
      const projectRecFirst = await createProject(owner.accessToken, 'DB Race Recovery Wins');
      const projectSyncFirst = await createProject(owner.accessToken, 'DB Race Sync Wins');
      const inst = await seedInstallation({ userId: owner.id });

      const repoId = '9007199254743601';
      const { fetchFn } = createDiscoveryMock(() => [
        { id: repoId, name: 'db-race-initial', defaultBranch: 'main' },
      ]);
      const { app } = buildReliableApp(fetchFn);

      for (const proj of [projectRecFirst, projectSyncFirst]) {
        await linkAndSelect({
          app,
          projectId: proj.id,
          token: owner.accessToken,
          installationId: inst.githubInstallationId,
          repositoryId: repoId,
        });
      }

      const linkRecFirst = await prisma.projectGitHubInstallation.findUniqueOrThrow({
        where: { projectId: projectRecFirst.id },
      });
      const repoRowRecFirst = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectRecFirst.id },
      });

      // Case 1: Mark IN_PROGRESS (opA), then recovery transaction locks projects FOR UPDATE while delayed syncRepositorySafely waits on the lock
      let raceClockMs = Date.parse('2026-12-17T12:00:00.000Z');
      const markA = await projectGitHubRepositoryRepository.markSyncInProgressSafely({
        projectId: projectRecFirst.id,
        actorUserId: owner.id,
        expectedRepoRowId: repoRowRecFirst.id,
        expectedLinkId: linkRecFirst.id,
        expectedInstallationDbId: inst.id,
        expectedGithubInstallationId: inst.githubInstallationId,
        expectedGithubRepositoryId: BigInt(repoId),
        staleThresholdMs: 120_000,
        nowFn: () => raceClockMs,
      });

      raceClockMs += 125_000;

      let signalLockHeld!: () => void;
      const lockHeld = new Promise<void>((resolve) => {
        signalLockHeld = resolve;
      });
      let releaseRecoveryTx!: () => void;
      const recoveryHold = new Promise<void>((resolve) => {
        releaseRecoveryTx = resolve;
      });

      const recoveryTxPromise = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM projects WHERE id = ${projectRecFirst.id}::uuid FOR UPDATE
        `;
        signalLockHeld();
        await recoveryHold;
        return tx.projectGitHubRepository.update({
          where: { id: repoRowRecFirst.id },
          data: {
            syncOperationState: 'FAILED',
            syncOperationId: null,
            lastSyncFailedAt: new Date(raceClockMs),
            lastSyncErrorCode: 'SYNC_INTERRUPTED',
            syncRetryable: true,
            lastSyncAttemptCount: 1,
          },
        });
      });

      await lockHeld;

      const delayedPersistPromise = projectGitHubRepositoryRepository
        .syncRepositorySafely({
          projectId: projectRecFirst.id,
          actorUserId: owner.id,
          expectedRepoRowId: repoRowRecFirst.id,
          expectedLinkId: linkRecFirst.id,
          expectedInstallationDbId: inst.id,
          expectedGithubInstallationId: inst.githubInstallationId,
          expectedGithubRepositoryId: BigInt(repoId),
          expectedLastSyncedAtMs: markA.baselineLastSyncedAtMs,
          expectedSyncOperationId: markA.syncOperationId,
          attemptCount: 1,
          update: {
            mode: 'synced',
            repository: {
              githubInstallationId: inst.githubInstallationId,
              githubRepositoryId: BigInt(repoId),
              ownerLogin: 'reliability-org',
              ownerType: 'ORGANIZATION',
              name: 'late-stale-persist-loser',
              fullName: 'reliability-org/late-stale-persist-loser',
              description: null,
              isPrivate: false,
              defaultBranch: 'main',
              htmlUrl: 'https://github.com/reliability-org/late-stale-persist-loser',
              archived: false,
              disabled: false,
              syncStatus: 'ACTIVE',
            },
          },
        })
        .catch((err: unknown) => err);

      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseRecoveryTx();

      const [recoveredRow, persistResult] = await Promise.all([
        recoveryTxPromise,
        delayedPersistPromise,
      ]);
      expect(recoveredRow.syncOperationState).toBe('FAILED');
      expect(recoveredRow.lastSyncErrorCode).toBe('SYNC_INTERRUPTED');
      expect(persistResult).toBeInstanceOf(Error);
      expect((persistResult as { code?: string }).code).toBe('PROJECT_GITHUB_SYNC_STALE');

      // Delayed failure write with stale opA must also be a strict no-op
      const lateFailureWrite = await projectGitHubRepositoryRepository.recordSyncFailureSafely({
        projectId: projectRecFirst.id,
        expectedRepoRowId: repoRowRecFirst.id,
        expectedGithubRepositoryId: BigInt(repoId),
        expectedLastSyncedAtMs: markA.baselineLastSyncedAtMs,
        expectedSyncOperationId: markA.syncOperationId,
        errorCode: 'UPSTREAM_SERVER_ERROR',
        retryable: true,
        attemptCount: 1,
      });
      expect(lateFailureWrite).toBeNull();

      const afterRecFirst = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectRecFirst.id },
      });
      expect(afterRecFirst.name).toBe('db-race-initial');
      expect(afterRecFirst.lastSyncErrorCode).toBe('SYNC_INTERRUPTED');

      // Newer Process B sync commits cleanly; older opA failure recording still cannot overwrite Process B
      const markB = await projectGitHubRepositoryRepository.markSyncInProgressSafely({
        projectId: projectRecFirst.id,
        actorUserId: owner.id,
        expectedRepoRowId: repoRowRecFirst.id,
        expectedLinkId: linkRecFirst.id,
        expectedInstallationDbId: inst.id,
        expectedGithubInstallationId: inst.githubInstallationId,
        expectedGithubRepositoryId: BigInt(repoId),
        staleThresholdMs: 120_000,
        nowFn: () => raceClockMs,
      });
      const procBCommitted = await projectGitHubRepositoryRepository.syncRepositorySafely({
        projectId: projectRecFirst.id,
        actorUserId: owner.id,
        expectedRepoRowId: repoRowRecFirst.id,
        expectedLinkId: linkRecFirst.id,
        expectedInstallationDbId: inst.id,
        expectedGithubInstallationId: inst.githubInstallationId,
        expectedGithubRepositoryId: BigInt(repoId),
        expectedLastSyncedAtMs: markB.baselineLastSyncedAtMs,
        expectedSyncOperationId: markB.syncOperationId,
        attemptCount: 1,
        update: {
          mode: 'synced',
          repository: {
            githubInstallationId: inst.githubInstallationId,
            githubRepositoryId: BigInt(repoId),
            ownerLogin: 'reliability-org',
            ownerType: 'ORGANIZATION',
            name: 'post-recovery-winner',
            fullName: 'reliability-org/post-recovery-winner',
            description: null,
            isPrivate: false,
            defaultBranch: 'release',
            htmlUrl: 'https://github.com/reliability-org/post-recovery-winner',
            archived: false,
            disabled: false,
            syncStatus: 'ACTIVE',
          },
        },
      });
      expect(procBCommitted.name).toBe('post-recovery-winner');
      expect(procBCommitted.syncOperationState).toBe('SUCCEEDED');

      const postWinFailureNoop = await projectGitHubRepositoryRepository.recordSyncFailureSafely({
        projectId: projectRecFirst.id,
        expectedRepoRowId: repoRowRecFirst.id,
        expectedGithubRepositoryId: BigInt(repoId),
        expectedLastSyncedAtMs: markA.baselineLastSyncedAtMs,
        expectedSyncOperationId: markA.syncOperationId,
        errorCode: 'NETWORK_TIMEOUT',
        retryable: true,
        attemptCount: 2,
      });
      expect(postWinFailureNoop).toBeNull();

      // Case 2: syncRepositoryInTx acquires projects lock first while recoverAbandonedSyncIfStaleSafely waits on the lock
      const linkSyncFirst = await prisma.projectGitHubInstallation.findUniqueOrThrow({
        where: { projectId: projectSyncFirst.id },
      });
      const repoRowSyncFirst = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectSyncFirst.id },
      });
      let syncFirstClockMs = Date.parse('2026-12-17T13:00:00.000Z');
      const markSyncFirst = await projectGitHubRepositoryRepository.markSyncInProgressSafely({
        projectId: projectSyncFirst.id,
        actorUserId: owner.id,
        expectedRepoRowId: repoRowSyncFirst.id,
        expectedLinkId: linkSyncFirst.id,
        expectedInstallationDbId: inst.id,
        expectedGithubInstallationId: inst.githubInstallationId,
        expectedGithubRepositoryId: BigInt(repoId),
        staleThresholdMs: 120_000,
        nowFn: () => syncFirstClockMs,
      });

      syncFirstClockMs += 125_000;

      let signalSyncLockHeld!: () => void;
      const syncLockHeld = new Promise<void>((resolve) => {
        signalSyncLockHeld = resolve;
      });
      let releaseSyncTx!: () => void;
      const syncTxHold = new Promise<void>((resolve) => {
        releaseSyncTx = resolve;
      });

      const winningPersistPromise = prisma.$transaction(async (tx) => {
        const saved = await projectGitHubRepositoryRepository.syncRepositoryInTx(tx, {
          projectId: projectSyncFirst.id,
          actorUserId: owner.id,
          expectedRepoRowId: repoRowSyncFirst.id,
          expectedLinkId: linkSyncFirst.id,
          expectedInstallationDbId: inst.id,
          expectedGithubInstallationId: inst.githubInstallationId,
          expectedGithubRepositoryId: BigInt(repoId),
          expectedLastSyncedAtMs: markSyncFirst.baselineLastSyncedAtMs,
          expectedSyncOperationId: markSyncFirst.syncOperationId,
          attemptCount: 1,
          update: {
            mode: 'synced',
            repository: {
              githubInstallationId: inst.githubInstallationId,
              githubRepositoryId: BigInt(repoId),
              ownerLogin: 'reliability-org',
              ownerType: 'ORGANIZATION',
              name: 'delayed-persist-winner',
              fullName: 'reliability-org/delayed-persist-winner',
              description: 'Committed before recovery',
              isPrivate: false,
              defaultBranch: 'main',
              htmlUrl: 'https://github.com/reliability-org/delayed-persist-winner',
              archived: false,
              disabled: false,
              syncStatus: 'ACTIVE',
            },
          },
        });
        signalSyncLockHeld();
        await syncTxHold;
        return saved;
      });

      await syncLockHeld;

      const blockedRecoveryPromise = projectGitHubRepositoryRepository.recoverAbandonedSyncIfStaleSafely({
        projectId: projectSyncFirst.id,
        expectedRepoRowId: repoRowSyncFirst.id,
        expectedSyncOperationId: markSyncFirst.syncOperationId,
        expectedLastSyncedAtMs: markSyncFirst.baselineLastSyncedAtMs,
        staleThresholdMs: 120_000,
        nowFn: () => syncFirstClockMs,
      });

      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseSyncTx();

      const [winningSaved, blockedRecoveryResult] = await Promise.all([
        winningPersistPromise,
        blockedRecoveryPromise,
      ]);
      expect(winningSaved.name).toBe('delayed-persist-winner');
      expect(winningSaved.syncOperationState).toBe('SUCCEEDED');
      expect(blockedRecoveryResult).toBeNull();

      const finalSyncFirstRow = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectSyncFirst.id },
      });
      expect(finalSyncFirstRow.name).toBe('delayed-persist-winner');
      expect(finalSyncFirstRow.syncOperationState).toBe('SUCCEEDED');
      expect(finalSyncFirstRow.syncOperationId).toBeNull();
    });
  });
});

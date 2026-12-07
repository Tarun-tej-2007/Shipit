import crypto from 'node:crypto';
import {
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type AuthResponse,
  MAX_GITHUB_DISCOVERY_PAGE,
  type PaginatedGitHubRepositoriesResponse,
  paginatedGitHubRepositoriesResponseSchema,
} from '@shipit/shared';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import {
  createGitHubIntegration,
  FetchGitHubApiClient,
  GitHubApiError,
  type GitHubRepositoryDiscoveryOptions,
  GitHubRateLimitError,
  InMemoryOAuthStateStore,
  isGitHubRateLimitError,
  MAX_DISCOVERY_UPSTREAM_PAGES,
  parseGitHubEnv,
  parseGitHubNextPageFromLinkHeader,
} from '../src/integrations/github/index.js';
import {
  gitHubInstallationRepository,
  type GitHubInstallationRepository,
} from '../src/repositories/githubInstallation.repository.js';
import { prisma } from '../src/repositories/prisma.js';

const TEST_APP_ID = '778899';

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

function buildRawRepoJsonItem(params: {
  id: string;
  nodeId?: string | null;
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
}): string {
  const ownerLogin = params.ownerLogin ?? 'shipit-org';
  const fullName = params.fullName ?? `${ownerLogin}/${params.name}`;
  const htmlUrl = params.htmlUrl ?? `https://github.com/${fullName}`;
  return `{"id":${params.id},"node_id":${JSON.stringify(params.nodeId ?? `R_${params.name}`)},"name":${JSON.stringify(params.name)},"full_name":${JSON.stringify(fullName)},"owner":{"id":${params.ownerId ?? '9007199254740995'},"login":${JSON.stringify(ownerLogin)},"type":${JSON.stringify(params.ownerType ?? 'Organization')}},"description":${JSON.stringify(params.description ?? null)},"private":${JSON.stringify(params.isPrivate ?? false)},"default_branch":${JSON.stringify(params.defaultBranch ?? 'main')},"html_url":${JSON.stringify(htmlUrl)},"archived":${JSON.stringify(params.archived ?? false)},"disabled":${JSON.stringify(params.disabled ?? false)}}`;
}

describe('Phase 2.2.5.1b — GitHub Installation Tokens & Repository Discovery', () => {
  const keyPair = generateTestKeyPair();
  const githubEnv = parseGitHubEnv({
    GITHUB_APP_ID: TEST_APP_ID,
    GITHUB_APP_CLIENT_ID: 'Iv1.disc778899',
    GITHUB_APP_CLIENT_SECRET: 'disc-client-secret-do-not-leak',
    GITHUB_APP_PRIVATE_KEY: keyPair.privateKey,
    GITHUB_APP_NAME: 'shipit-discovery-test-app',
    GITHUB_APP_WEBHOOK_SECRET: 'disc-webhook-secret-do-not-leak',
    GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
  });

  const createdUserIds: string[] = [];
  const createdInstallationIds: bigint[] = [];

  async function registerUser(prefix: string) {
    const app = createApp();
    const email = `${prefix}-${crypto.randomUUID()}@ghdisc.shipit.local`;
    const res = await request(app).post('/api/v1/auth/register').send({
      name: `GH Disc ${prefix}`,
      email,
      password: 'DiscoveryPassword123',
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

  async function seedInstallation(params: {
    userId: string;
    githubInstallationId?: bigint;
    appId?: bigint;
    suspendedAt?: Date | null;
    status?: 'ACTIVE' | 'SUSPENDED' | 'DISCONNECTED' | 'UNINSTALLED';
    disconnectedAt?: Date | null;
    uninstalledAt?: Date | null;
  }) {
    const githubInstallationId = params.githubInstallationId ?? createUniqueBigIntId();
    createdInstallationIds.push(githubInstallationId);

    const record = await gitHubInstallationRepository.upsertVerifiedInstallation({
      githubInstallationId,
      appId: params.appId ?? BigInt(TEST_APP_ID),
      accountId: createUniqueBigIntId(),
      accountLogin: `disc-org-${githubInstallationId.toString()}`,
      accountType: 'ORGANIZATION',
      targetType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      connectedByUserId: params.userId,
      connectedGithubUserId: 9007199254740993n,
      connectedGithubLogin: 'disc-owner-gh',
      suspendedAt: params.suspendedAt ?? null,
    });

    if (params.status && params.status !== record.status) {
      return gitHubInstallationRepository.updateLifecycle(record.id, {
        status: params.status,
        suspendedAt: params.suspendedAt,
        disconnectedAt: params.disconnectedAt,
        uninstalledAt: params.uninstalledAt,
      });
    }

    return record;
  }

  function buildConfiguredApp(
    fetchFn: typeof fetch,
    discoveryOptions?: GitHubRepositoryDiscoveryOptions,
  ) {
    const integration = createGitHubIntegration(githubEnv, {
      stateStore: new InMemoryOAuthStateStore(false),
      apiClient: new FetchGitHubApiClient({ fetchFn }),
      discoveryOptions,
    });
    return {
      integration,
      app: createApp({
        gitHubInstallationService: integration.installationService,
        gitHubWebhookService: integration.webhookService,
        gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
      }),
    };
  }

  afterAll(async () => {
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

  describe('Installation Access Token Security', () => {
    it('authenticates token exchange with RS256 App JWT, never persists token, and allows only owned ACTIVE installations', async () => {
      const owner = await registerUser('tok-owner');
      const inst = await seedInstallation({ userId: owner.id });

      let capturedAuthHeader = '';
      let capturedUrl = '';
      let capturedMethod = '';
      let capturedBody: RequestInit['body'];
      const issuedToken = 'ghs_shortLivedInstallationTokenSecret12345';

      const mockFetch = vi.fn<typeof fetch>((input, init) => {
        capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        capturedMethod = init?.method ?? 'GET';
        capturedBody = init?.body;
        const headers = new Headers(init?.headers);
        capturedAuthHeader = headers.get('authorization') ?? '';

        return Promise.resolve(
          new Response(
            JSON.stringify({
              token: issuedToken,
              expires_at: '2026-12-07T11:30:00Z',
              permissions: { contents: 'read', metadata: 'read' },
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          ),
        );
      });

      const integration = createGitHubIntegration(githubEnv, {
        stateStore: new InMemoryOAuthStateStore(false),
        apiClient: new FetchGitHubApiClient({ fetchFn: mockFetch }),
      });

      const tokenResult = await integration.installationTokenService.createInstallationToken(
        owner.id,
        inst.githubInstallationId,
      );

      expect(capturedMethod).toBe('POST');
      expect(capturedUrl).toBe(
        `https://api.github.com/app/installations/${inst.githubInstallationId.toString()}/access_tokens`,
      );
      expect(capturedBody).toBeUndefined();
      expect(capturedAuthHeader.startsWith('Bearer ')).toBe(true);

      const appJwtToken = capturedAuthHeader.slice('Bearer '.length);
      const verifiedClaims = jwt.verify(appJwtToken, keyPair.publicKey, {
        algorithms: ['RS256'],
      }) as jwt.JwtPayload;
      expect(verifiedClaims.iss).toBe(TEST_APP_ID);

      expect(tokenResult.token).toBe(issuedToken);
      expect(tokenResult.installationId).toBe(inst.githubInstallationId);
      expect(tokenResult.permissions).toEqual({ contents: 'read', metadata: 'read' });

      // Token must NEVER be persisted in PostgreSQL
      const persistedRow = await gitHubInstallationRepository.findById(inst.id);
      const serializedDbRow = JSON.stringify(persistedRow, (_k: string, v: unknown): unknown =>
        typeof v === 'bigint' ? v.toString() : v,
      );
      expect(serializedDbRow).not.toContain(issuedToken);
      expect(serializedDbRow).not.toContain(appJwtToken);
    });

    it('rejects missing, non-owned, inactive (SUSPENDED/DISCONNECTED/UNINSTALLED), and unconfigured installations', async () => {
      const owner = await registerUser('tok-guard-owner');
      const stranger = await registerUser('tok-guard-stranger');

      const activeInst = await seedInstallation({ userId: owner.id });
      const suspendedInst = await seedInstallation({
        userId: owner.id,
        suspendedAt: new Date('2026-12-07T08:00:00.000Z'),
      });
      const disconnectedInst = await seedInstallation({
        userId: owner.id,
        status: 'DISCONNECTED',
        disconnectedAt: new Date('2026-12-07T09:00:00.000Z'),
      });
      const uninstalledInst = await seedInstallation({
        userId: owner.id,
        status: 'UNINSTALLED',
        uninstalledAt: new Date('2026-12-07T09:30:00.000Z'),
      });

      const fetchSpy = vi.fn<typeof fetch>();
      const { app } = buildConfiguredApp(fetchSpy);

      // Missing installation -> 404
      const missingRes = await request(app)
        .get(`/api/v1/github/installations/${createUniqueBigIntId().toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(missingRes.status).toBe(404);
      expect((missingRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_FOUND',
      );

      // Non-owned installation -> 404
      const nonOwnerRes = await request(app)
        .get(`/api/v1/github/installations/${activeInst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${stranger.accessToken}`);
      expect(nonOwnerRes.status).toBe(404);
      expect((nonOwnerRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_FOUND',
      );

      // SUSPENDED, DISCONNECTED, UNINSTALLED -> 409 GITHUB_INSTALLATION_NOT_ACTIVE
      for (const inactive of [suspendedInst, disconnectedInst, uninstalledInst]) {
        const res = await request(app)
          .get(`/api/v1/github/installations/${inactive.githubInstallationId.toString()}/repositories`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(res.status).toBe(409);
        expect((res.body as ApiErrorResponse).error.code).toBe('GITHUB_INSTALLATION_NOT_ACTIVE');
      }

      // Unconfigured GitHub App -> 503 GITHUB_NOT_CONFIGURED
      const disabledIntegration = createGitHubIntegration({ enabled: false, config: null });
      const unconfiguredApp = createApp({
        gitHubInstallationService: disabledIntegration.installationService,
        gitHubRepositoryDiscoveryService: disabledIntegration.repositoryDiscoveryService,
      });
      const unconfRes = await request(unconfiguredApp)
        .get(`/api/v1/github/installations/${activeInst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(unconfRes.status).toBe(503);
      expect((unconfRes.body as ApiErrorResponse).error.code).toBe('GITHUB_NOT_CONFIGURED');

      // Zero GitHub API requests were issued for any rejected check above
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('redacts both App JWTs and installation tokens from downstream errors and maps token rejections/rate limits', async () => {
      const owner = await registerUser('tok-redact-owner');
      const inst = await seedInstallation({ userId: owner.id });

      const leakedTokenSecret = 'ghs_secretTokenMustBeRedacted987654';
      let capturedJwt = '';

      // 1. Upstream rejects token creation while echoing bearer JWT -> redacted as 502 GITHUB_API_ERROR
      const rejectedTokenFetch = vi.fn<typeof fetch>((_input, init) => {
        const auth = new Headers(init?.headers).get('authorization') ?? '';
        capturedJwt = auth.replace(/^Bearer\s+/, '');
        return Promise.resolve(
          new Response(
            JSON.stringify({ message: `Unauthorized with Bearer ${capturedJwt}` }),
            { status: 401, headers: { 'content-type': 'application/json' } },
          ),
        );
      });
      const { app: rejectApp, integration: rejectIntegration } = buildConfiguredApp(rejectedTokenFetch);

      await expect(
        rejectIntegration.installationTokenService.createInstallationToken(
          owner.id,
          inst.githubInstallationId,
        ),
      ).rejects.toBeInstanceOf(GitHubApiError);

      const httpRejectRes = await request(rejectApp)
        .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(httpRejectRes.status).toBe(502);
      const rejectJson = JSON.stringify(httpRejectRes.body);
      expect(rejectJson).not.toContain(capturedJwt);
      expect(rejectJson).not.toContain('BEGIN RSA PRIVATE KEY');

      // 2. Repository discovery error echoing installation token -> redacted in error & response
      const repoErrorFetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/access_tokens')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ token: leakedTokenSecret, expires_at: '2026-12-07T12:00:00Z' }),
              { status: 201, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ message: `Upstream error with Bearer ${leakedTokenSecret}` }),
            { status: 500, headers: { 'content-type': 'application/json' } },
          ),
        );
      });
      const { app: repoErrApp } = buildConfiguredApp(repoErrorFetch);
      const repoErrRes = await request(repoErrApp)
        .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(repoErrRes.status).toBe(502);
      expect(JSON.stringify(repoErrRes.body)).not.toContain(leakedTokenSecret);

      // 3. GitHub rate limiting -> 429 GITHUB_RATE_LIMITED
      const rateLimitFetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/access_tokens')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ token: leakedTokenSecret, expires_at: '2026-12-07T12:00:00Z' }),
              { status: 201, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ message: 'API rate limit exceeded for installation' }), {
            status: 403,
            headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '0' },
          }),
        );
      });
      const { app: rateApp, integration: rateIntegration } = buildConfiguredApp(rateLimitFetch);
      await expect(
        rateIntegration.repositoryDiscoveryService.listInstallationRepositories(
          owner.id,
          inst.githubInstallationId,
          { page: 1, limit: 20, visibility: 'all', includeArchived: true },
        ),
      ).rejects.toBeInstanceOf(GitHubRateLimitError);

      const rateRes = await request(rateApp)
        .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(rateRes.status).toBe(429);
      expect((rateRes.body as ApiErrorResponse).error.code).toBe('GITHUB_RATE_LIMITED');
      expect(JSON.stringify(rateRes.body)).not.toContain(leakedTokenSecret);
    });

    it('rejects App ID mismatches and DB lookup failures, and normalizes all token exchange failures without leaking secrets or upstream messages', async () => {
      const owner = await registerUser('tok-hardening-owner');
      const mismatchedAppInst = await seedInstallation({
        userId: owner.id,
        appId: BigInt(TEST_APP_ID) + 1n,
      });
      const validInst = await seedInstallation({ userId: owner.id });

      // 1. App ID mismatch -> 403 GITHUB_INSTALLATION_APP_MISMATCH (0 HTTP calls)
      const noCallFetch = vi.fn<typeof fetch>();
      const { app: mismatchApp, integration: mismatchIntegration } = buildConfiguredApp(noCallFetch);
      await expect(
        mismatchIntegration.installationTokenService.createInstallationToken(
          owner.id,
          mismatchedAppInst.githubInstallationId,
        ),
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'GITHUB_INSTALLATION_APP_MISMATCH',
      });
      const mismatchRes = await request(mismatchApp)
        .get(
          `/api/v1/github/installations/${mismatchedAppInst.githubInstallationId.toString()}/repositories`,
        )
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(mismatchRes.status).toBe(403);
      expect((mismatchRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_APP_MISMATCH',
      );
      expect(noCallFetch).not.toHaveBeenCalled();

      // 2. Database ownership lookup failure -> 500 GITHUB_INSTALLATION_PERSISTENCE_ERROR
      const failingRepo: GitHubInstallationRepository = {
        ...gitHubInstallationRepository,
        findByGitHubInstallationIdAndUserId: vi
          .fn()
          .mockRejectedValue(new Error('raw postgres socket failure credential=secret')),
      };
      const dbFailIntegration = createGitHubIntegration(githubEnv, {
        stateStore: new InMemoryOAuthStateStore(false),
        apiClient: new FetchGitHubApiClient({ fetchFn: noCallFetch }),
        installationRepository: failingRepo,
      });
      await expect(
        dbFailIntegration.installationTokenService.createInstallationToken(
          owner.id,
          validInst.githubInstallationId,
        ),
      ).rejects.toMatchObject({
        statusCode: 500,
        code: 'GITHUB_INSTALLATION_PERSISTENCE_FAILED',
      });
      const dbFailApp = createApp({
        gitHubInstallationService: dbFailIntegration.installationService,
        gitHubWebhookService: dbFailIntegration.webhookService,
        gitHubRepositoryDiscoveryService: dbFailIntegration.repositoryDiscoveryService,
      });
      const dbFailRes = await request(dbFailApp)
        .get(`/api/v1/github/installations/${validInst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(dbFailRes.status).toBe(500);
      expect((dbFailRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_PERSISTENCE_FAILED',
      );
      expect(JSON.stringify(dbFailRes.body)).not.toContain('raw postgres socket failure');

      // 3. Upstream 403 (non-rate-limit), 404, 422, and 5xx map to 502 with fixed safe messages
      const upstreamLeakMarker = 'UPSTREAM_INTERNAL_DEBUG_TOKEN_XYZ';
      for (const scenario of [
        { status: 403, expectedMsg: 'GitHub rejected installation access token request' },
        { status: 404, expectedMsg: 'GitHub rejected installation access token request' },
        { status: 422, expectedMsg: 'GitHub rejected installation access token request' },
        { status: 500, expectedMsg: 'Failed to request GitHub installation access token' },
        { status: 503, expectedMsg: 'Failed to request GitHub installation access token' },
      ]) {
        let seenJwt = '';
        const errFetch = vi.fn<typeof fetch>((_input, init) => {
          seenJwt = (new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer\s+/, '');
          return Promise.resolve(
            new Response(
              JSON.stringify({
                message: `${upstreamLeakMarker} Bearer ${seenJwt} ghs_secretInBody12345`,
              }),
              { status: scenario.status, headers: { 'content-type': 'application/json' } },
            ),
          );
        });
        const { app, integration } = buildConfiguredApp(errFetch);

        let serviceErr: unknown;
        try {
          await integration.installationTokenService.createInstallationToken(
            owner.id,
            validInst.githubInstallationId,
          );
        } catch (err) {
          serviceErr = err;
        }
        expect(serviceErr).toBeInstanceOf(GitHubApiError);
        expect((serviceErr as GitHubApiError).statusCode).toBe(502);
        expect((serviceErr as GitHubApiError).message).toBe(scenario.expectedMsg);

        const res = await request(app)
          .get(
            `/api/v1/github/installations/${validInst.githubInstallationId.toString()}/repositories`,
          )
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(res.status).toBe(502);
        const resBody = res.body as ApiErrorResponse;
        expect(resBody.error.code).toBe('GITHUB_API_ERROR');
        expect(resBody.error.message).toBe(scenario.expectedMsg);
        const serialized = JSON.stringify(resBody);
        expect(serialized).not.toContain(upstreamLeakMarker);
        expect(serialized).not.toContain(seenJwt);
        expect(serialized).not.toContain('ghs_secretInBody12345');
      }

      // 4. Upstream 429 on /access_tokens -> 429 GITHUB_RATE_LIMITED
      const token429Fetch = vi.fn<typeof fetch>(() =>
        Promise.resolve(
          new Response(JSON.stringify({ message: `${upstreamLeakMarker} rate limit` }), {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'x-ratelimit-remaining': '0',
              'retry-after': '30',
            },
          }),
        ),
      );
      const { app: app429, integration: int429 } = buildConfiguredApp(token429Fetch);
      await expect(
        int429.installationTokenService.createInstallationToken(
          owner.id,
          validInst.githubInstallationId,
        ),
      ).rejects.toBeInstanceOf(GitHubRateLimitError);
      const res429 = await request(app429)
        .get(`/api/v1/github/installations/${validInst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(res429.status).toBe(429);
      expect((res429.body as ApiErrorResponse).error.code).toBe('GITHUB_RATE_LIMITED');
      expect(JSON.stringify(res429.body)).not.toContain(upstreamLeakMarker);

      // 5. Network failure and timeout during /access_tokens -> 502 with fixed safe message & zero raw leak
      for (const thrown of [
        new Error('ECONNREFUSED socket internal_secret_jwt_hint'),
        Object.assign(new Error('The operation timed out internal_timeout_secret'), {
          name: 'TimeoutError',
        }),
      ]) {
        const failFetch = vi.fn<typeof fetch>().mockRejectedValue(thrown);
        const { app: failApp, integration: failInt } = buildConfiguredApp(failFetch);
        await expect(
          failInt.installationTokenService.createInstallationToken(
            owner.id,
            validInst.githubInstallationId,
          ),
        ).rejects.toMatchObject({
          statusCode: 502,
          code: 'GITHUB_API_ERROR',
          message: 'Failed to request GitHub installation access token',
        });
        const failRes = await request(failApp)
          .get(
            `/api/v1/github/installations/${validInst.githubInstallationId.toString()}/repositories`,
          )
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(failRes.status).toBe(502);
        const body = failRes.body as ApiErrorResponse;
        expect(body.error.message).toBe('Failed to request GitHub installation access token');
        expect(JSON.stringify(body)).not.toContain('internal_secret_jwt_hint');
        expect(JSON.stringify(body)).not.toContain('internal_timeout_secret');
      }

      // 6. Invalid token response schema and invalid expiration timestamp
      const badSchemaFetch = vi.fn<typeof fetch>(() =>
        Promise.resolve(
          new Response(JSON.stringify({ token: '', expires_at: '2026-12-07T12:00:00Z' }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );
      const { integration: badSchemaInt } = buildConfiguredApp(badSchemaFetch);
      await expect(
        badSchemaInt.installationTokenService.createInstallationToken(
          owner.id,
          validInst.githubInstallationId,
        ),
      ).rejects.toMatchObject({
        statusCode: 502,
        code: 'GITHUB_API_ERROR',
      });

      const badExpiryFetch = vi.fn<typeof fetch>(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              token: 'ghs_badExpiryTokenMustRedact999',
              expires_at: 'not-a-valid-iso-timestamp',
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          ),
        ),
      );
      const { integration: badExpiryInt } = buildConfiguredApp(badExpiryFetch);
      await expect(
        badExpiryInt.installationTokenService.createInstallationToken(
          owner.id,
          validInst.githubInstallationId,
        ),
      ).rejects.toMatchObject({
        statusCode: 502,
        code: 'GITHUB_API_ERROR',
      });
    });
  });

  describe('Repository Discovery, Pagination, BigInt Precision & Filtering', () => {
    it('rejects unauthenticated requests with 401 and invalid IDs/queries with 400', async () => {
      const owner = await registerUser('disc-auth-owner');
      const inst = await seedInstallation({ userId: owner.id });
      const { app } = buildConfiguredApp(vi.fn<typeof fetch>());

      const unauthRes = await request(app).get(
        `/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`,
      );
      expect(unauthRes.status).toBe(401);

      for (const badId of ['abc', '0', '-5', '9223372036854775808']) {
        const res = await request(app)
          .get(`/api/v1/github/installations/${badId}/repositories`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(res.status).toBe(400);
        expect((res.body as ApiErrorResponse).error.code).toBe('VALIDATION_ERROR');
      }

      for (const badQuery of [
        'limit=51',
        'limit=0',
        'page=0',
        `page=${MAX_GITHUB_DISCOVERY_PAGE + 1}`,
        'visibility=internal',
        'includeArchived=maybe',
      ]) {
        const res = await request(app)
          .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories?${badQuery}`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(res.status).toBe(400);
        expect((res.body as ApiErrorResponse).error.code).toBe('VALIDATION_ERROR');
      }
    });

    it('retrieves multiple pages via Link headers, preserves >53-bit BigInt IDs, filters accurately, and never leaks tokens', async () => {
      const owner = await registerUser('disc-multi-owner');
      const inst = await seedInstallation({ userId: owner.id });
      const shortLivedToken = 'ghs_multiPageTokenDoNotExpose';

      const repo1Id = '9007199254740993'; // Number.MAX_SAFE_INTEGER + 2
      const repo2Id = '9007199254740999';
      const repo3Id = '9223372036854775807'; // signed 64-bit max

      const mockFetch = vi.fn<typeof fetch>((input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const auth = new Headers(init?.headers).get('authorization') ?? '';

        if (url.includes('/access_tokens')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ token: shortLivedToken, expires_at: '2026-12-07T12:00:00Z' }),
              { status: 201, headers: { 'content-type': 'application/json' } },
            ),
          );
        }

        expect(auth).toBe(`Bearer ${shortLivedToken}`);
        const parsedUrl = new URL(url);
        const page = parsedUrl.searchParams.get('page');

        if (page === '1') {
          const p1Body = `{"total_count":3,"repositories":[${buildRawRepoJsonItem({
            id: repo1Id,
            name: 'shipit-api',
            description: 'Core API deployment backend',
            isPrivate: true,
            archived: false,
          })},${buildRawRepoJsonItem({
            id: repo2Id,
            name: 'shipit-web',
            description: 'React frontend dashboard',
            isPrivate: false,
            archived: false,
          })}]}`;
          return Promise.resolve(
            new Response(p1Body, {
              status: 200,
              headers: {
                'content-type': 'application/json',
                link: '<https://api.github.com/installation/repositories?per_page=100&page=2>; rel="next", <https://api.github.com/installation/repositories?per_page=100&page=2>; rel="last"',
              },
            }),
          );
        }

        if (page === '2') {
          const p2Body = `{"total_count":3,"repositories":[${buildRawRepoJsonItem({
            id: repo3Id,
            name: 'legacy-api-archive',
            ownerId: '9007199254740997',
            ownerLogin: 'legacy-user',
            ownerType: 'User',
            description: 'Archived API prototype',
            isPrivate: true,
            archived: true,
            disabled: true,
          })}]}`;
          return Promise.resolve(
            new Response(p2Body, {
              status: 200,
              headers: {
                'content-type': 'application/json',
                link: '<https://api.github.com/installation/repositories?per_page=100&page=1>; rel="prev"',
              },
            }),
          );
        }

        return Promise.resolve(new Response('Not Found', { status: 404 }));
      });

      const { app } = buildConfiguredApp(mockFetch);

      // 1. Default listing returns all 3 repos across 2 pages with exact BigInt decimal string IDs & truncated: false
      const allRes = await request(app)
        .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      expect(allRes.status).toBe(200);
      expect(JSON.stringify(allRes.body)).not.toContain(shortLivedToken);
      const allData = (allRes.body as ApiSuccessResponse<PaginatedGitHubRepositoriesResponse>).data;
      expect(() => paginatedGitHubRepositoriesResponseSchema.parse(allData)).not.toThrow();
      expect(allData.items).toHaveLength(3);
      expect(allData.items.map((r) => r.id)).toEqual([repo1Id, repo2Id, repo3Id]);
      expect(allData.items[2]?.ownerType).toBe('USER');
      expect(allData.items[2]?.archived).toBe(true);
      expect(allData.items[2]?.disabled).toBe(true);
      expect(allData.discovery).toEqual({
        truncated: false,
        maxPages: MAX_DISCOVERY_UPSTREAM_PAGES,
        fetchedPages: 2,
        upstreamTotalCount: 3,
      });

      // 2. Filter by search + visibility=private + includeArchived=false
      const filteredRes = await request(app)
        .get(
          `/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories?search=api&visibility=private&includeArchived=false`,
        )
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(filteredRes.status).toBe(200);
      const filteredData = (
        filteredRes.body as ApiSuccessResponse<PaginatedGitHubRepositoriesResponse>
      ).data;
      expect(filteredData.items.map((r) => r.id)).toEqual([repo1Id]);
      expect(filteredData.pagination.total).toBe(1);

      // 3. ShipIt pagination after filtering (limit=2, page=2)
      const pagedRes = await request(app)
        .get(
          `/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories?limit=2&page=2`,
        )
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(pagedRes.status).toBe(200);
      const pagedData = (pagedRes.body as ApiSuccessResponse<PaginatedGitHubRepositoriesResponse>)
        .data;
      expect(pagedData.items.map((r) => r.id)).toEqual([repo3Id]);
      expect(pagedData.pagination).toEqual({
        page: 2,
        limit: 2,
        total: 3,
        totalPages: 2,
        hasNextPage: false,
        hasPreviousPage: true,
      });

      // Verify Link helper cleanly extracts next page
      expect(
        parseGitHubNextPageFromLinkHeader(
          '<https://api.github.com/installation/repositories?per_page=100&page=4>; rel="next"',
        ),
      ).toBe(4);
      expect(parseGitHubNextPageFromLinkHeader(undefined)).toBeNull();
    });

    it('rejects malformed upstream payloads and enforces the 20-page safety cap with explicit truncation metadata', async () => {
      const owner = await registerUser('disc-cap-owner');
      const inst = await seedInstallation({ userId: owner.id });

      // 1. Malformed upstream payload -> 502 GITHUB_API_ERROR
      const malformedFetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/access_tokens')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ token: 'ghs_malformedTestToken', expires_at: '2026-12-07T12:00:00Z' }),
              { status: 201, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(
          new Response('{"total_count":1,"repositories":[{"id":9007199254740992,"name":""}]}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      });
      const { app: badApp } = buildConfiguredApp(malformedFetch);
      const badRes = await request(badApp)
        .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(badRes.status).toBe(502);
      expect((badRes.body as ApiErrorResponse).error.code).toBe('GITHUB_API_ERROR');

      // 2. Hard upper bound of 20 upstream pages sets discovery.truncated = true rather than claiming completeness
      const cappedFetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/access_tokens')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ token: 'ghs_cappedTokenSecret', expires_at: '2026-12-07T12:00:00Z' }),
              { status: 201, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        const repoId = (9007199254740993n + BigInt(page)).toString();
        const body = `{"total_count":2500,"repositories":[${buildRawRepoJsonItem({
          id: repoId,
          name: `repo-${page}`,
        })}]}`;
        return Promise.resolve(
          new Response(body, {
            status: 200,
            headers: {
              'content-type': 'application/json',
              link: `<https://api.github.com/installation/repositories?per_page=100&page=${page + 1}>; rel="next"`,
            },
          }),
        );
      });

      const { app: cappedApp } = buildConfiguredApp(cappedFetch);
      const cappedRes = await request(cappedApp)
        .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      expect(cappedRes.status).toBe(200);
      const cappedData = (
        cappedRes.body as ApiSuccessResponse<PaginatedGitHubRepositoriesResponse>
      ).data;
      expect(cappedData.discovery).toEqual({
        truncated: true,
        maxPages: 20,
        fetchedPages: 20,
        upstreamTotalCount: 2500,
      });
      expect(cappedData.pagination.total).toBe(20);
      // 1 token call + exactly 20 repository discovery calls (never page 21)
      expect(cappedFetch).toHaveBeenCalledTimes(21);
    });

    it('normalizes header-only 403 rate limits, 404/422/429 upstream errors, and network/stream failures without exposing secrets or arbitrary upstream messages', async () => {
      const owner = await registerUser('disc-err-owner');
      const inst = await seedInstallation({ userId: owner.id });
      const shortToken = 'ghs_discoverySecretTokenNeverLeak777';
      const upstreamSecretLeak = 'UPSTREAM_RAW_ERROR_DETAIL_FORBIDDEN_TO_CLIENT';

      // Verify FetchGitHubApiClient preserves only normalized rate-limit headers and drops sensitive headers
      const clientRateFetch = vi.fn<typeof fetch>(() =>
        Promise.resolve(
          new Response(JSON.stringify({ message: `Forbidden Bearer ${shortToken}` }), {
            status: 403,
            headers: {
              'content-type': 'application/json',
              'X-RateLimit-Remaining': '0',
              'X-RateLimit-Reset': '1796644800',
              'Retry-After': '45',
              'Set-Cookie': 'gh_sess=top_secret_cookie',
              'X-GitHub-Internal-Secret': 'should_not_retain',
            },
          }),
        ),
      );
      const headerClient = new FetchGitHubApiClient({ fetchFn: clientRateFetch });
      let capturedApiError: GitHubApiError | undefined;
      try {
        await headerClient.request({
          method: 'GET',
          path: '/installation/repositories',
          bearerToken: shortToken,
        });
      } catch (err) {
        capturedApiError = err as GitHubApiError;
      }
      expect(capturedApiError).toBeInstanceOf(GitHubApiError);
      expect(capturedApiError?.upstreamHeaders).toEqual({
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': '1796644800',
        'retry-after': '45',
      });
      expect(capturedApiError?.message).not.toContain(shortToken);
      expect(isGitHubRateLimitError(capturedApiError!)).toBe(true);

      // 1. Header-only rate-limited 403 (body omits "rate limit" text) -> 429 GITHUB_RATE_LIMITED
      const headerOnly403Fetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/access_tokens')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ token: shortToken, expires_at: '2026-12-07T12:00:00Z' }),
              { status: 201, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ message: `${upstreamSecretLeak} Forbidden` }), {
            status: 403,
            headers: {
              'content-type': 'application/json',
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': '1796644800',
            },
          }),
        );
      });
      const { app: header403App } = buildConfiguredApp(headerOnly403Fetch);
      const header403Res = await request(header403App)
        .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(header403Res.status).toBe(429);
      expect((header403Res.body as ApiErrorResponse).error.code).toBe('GITHUB_RATE_LIMITED');
      expect(JSON.stringify(header403Res.body)).not.toContain(upstreamSecretLeak);
      expect(JSON.stringify(header403Res.body)).not.toContain(shortToken);

      // 2. Upstream 429 -> 429 GITHUB_RATE_LIMITED
      const upstream429Fetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/access_tokens')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ token: shortToken, expires_at: '2026-12-07T12:00:00Z' }),
              { status: 201, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ message: `${upstreamSecretLeak} Too many requests` }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '10' },
          }),
        );
      });
      const { app: app429 } = buildConfiguredApp(upstream429Fetch);
      const res429 = await request(app429)
        .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(res429.status).toBe(429);
      expect((res429.body as ApiErrorResponse).error.code).toBe('GITHUB_RATE_LIMITED');
      expect(JSON.stringify(res429.body)).not.toContain(upstreamSecretLeak);

      // 3. Upstream 404 and 422 normalize to 502 GITHUB_API_ERROR with fixed safe message
      for (const status of [404, 422]) {
        const errFetch = vi.fn<typeof fetch>((input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url.includes('/access_tokens')) {
            return Promise.resolve(
              new Response(
                JSON.stringify({ token: shortToken, expires_at: '2026-12-07T12:00:00Z' }),
                { status: 201, headers: { 'content-type': 'application/json' } },
              ),
            );
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({ message: `${upstreamSecretLeak} Bearer ${shortToken}` }),
              { status, headers: { 'content-type': 'application/json' } },
            ),
          );
        });
        const { app } = buildConfiguredApp(errFetch);
        const res = await request(app)
          .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(res.status).toBe(502);
        const body = res.body as ApiErrorResponse;
        expect(body.error.code).toBe('GITHUB_API_ERROR');
        expect(body.error.message).toBe(
          'GitHub rejected repository discovery request for installation',
        );
        expect(JSON.stringify(body)).not.toContain(upstreamSecretLeak);
        expect(JSON.stringify(body)).not.toContain(shortToken);
      }

      // 4. Network failure & response-stream failure during /installation/repositories -> 502 fixed safe message
      const streamErrorFetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/access_tokens')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ token: shortToken, expires_at: '2026-12-07T12:00:00Z' }),
              { status: 201, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: () => Promise.reject(new Error(`Stream reset carrying ${shortToken}`)),
        } as unknown as Response);
      });
      const { app: streamApp } = buildConfiguredApp(streamErrorFetch);
      const streamRes = await request(streamApp)
        .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(streamRes.status).toBe(502);
      expect((streamRes.body as ApiErrorResponse).error.code).toBe('GITHUB_API_ERROR');
      expect((streamRes.body as ApiErrorResponse).error.message).toBe(
        'Failed to retrieve GitHub installation repositories',
      );
      expect(JSON.stringify(streamRes.body)).not.toContain(shortToken);
      expect(JSON.stringify(streamRes.body)).not.toContain('Stream reset');

      const networkDiscoveryFetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/access_tokens')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ token: shortToken, expires_at: '2026-12-07T12:00:00Z' }),
              { status: 201, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return Promise.reject(new Error(`ECONNRESET raw socket ${shortToken}`));
      });
      const { app: netApp } = buildConfiguredApp(networkDiscoveryFetch);
      const netRes = await request(netApp)
        .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(netRes.status).toBe(502);
      expect((netRes.body as ApiErrorResponse).error.message).toBe(
        'Failed to retrieve GitHub installation repositories',
      );
      expect(JSON.stringify(netRes.body)).not.toContain('ECONNRESET');
      expect(JSON.stringify(netRes.body)).not.toContain(shortToken);
    });

    it('supports public/archived/description filtering, deduplication, Link fallback, beyond-range pagination consistency, and rejects malformed/non-advancing Link headers', async () => {
      const owner = await registerUser('disc-edge-owner');
      const inst = await seedInstallation({ userId: owner.id });
      const shortToken = 'ghs_edgePaginationTokenNeverLeak';

      const idPublicActive = '9007199254741001';
      const idPrivateArchived = '9007199254741002';
      const idPublicArchived = '9007199254741003';

      // Missing Link header fallback across 2 upstream pages (upstreamPerPage=2, total_count=3) + duplicate ID
      const fallbackFetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/access_tokens')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ token: shortToken, expires_at: '2026-12-07T12:00:00Z' }),
              { status: 201, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        if (page === 1) {
          const body = `{"total_count":3,"repositories":[${buildRawRepoJsonItem({
            id: idPublicActive,
            name: 'portal-ui',
            description: 'Customer Observability Dashboard',
            isPrivate: false,
            archived: false,
          })},${buildRawRepoJsonItem({
            id: idPrivateArchived,
            name: 'old-billing',
            description: 'Legacy payment worker',
            isPrivate: true,
            archived: true,
          })}]}`;
          return Promise.resolve(
            new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
          );
        }
        const p2Body = `{"total_count":3,"repositories":[${buildRawRepoJsonItem({
          id: idPublicActive,
          name: 'portal-ui',
          description: 'Customer Observability Dashboard',
          isPrivate: false,
          archived: false,
        })},${buildRawRepoJsonItem({
          id: idPublicArchived,
          name: 'docs-v1',
          description: 'Public archive dashboard mirror',
          isPrivate: false,
          archived: true,
        })}]}`;
        return Promise.resolve(
          new Response(p2Body, { status: 200, headers: { 'content-type': 'application/json' } }),
        );
      });

      const { app: edgeApp } = buildConfiguredApp(fallbackFetch, { upstreamPerPage: 2 });

      // 1. Public visibility + includeArchived=true vs includeArchived=false
      const pubAllRes = await request(edgeApp)
        .get(
          `/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories?visibility=public&includeArchived=true`,
        )
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(pubAllRes.status).toBe(200);
      const pubAllData = (
        pubAllRes.body as ApiSuccessResponse<PaginatedGitHubRepositoriesResponse>
      ).data;
      expect(pubAllData.items.map((r) => r.id)).toEqual([idPublicActive, idPublicArchived]);
      expect(pubAllData.pagination.total).toBe(2);
      expect(pubAllData.discovery).toEqual({
        truncated: false,
        maxPages: MAX_DISCOVERY_UPSTREAM_PAGES,
        fetchedPages: 2,
        upstreamTotalCount: 3,
      });

      const pubActiveOnlyRes = await request(edgeApp)
        .get(
          `/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories?visibility=public&includeArchived=false`,
        )
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(pubActiveOnlyRes.status).toBe(200);
      expect(
        (pubActiveOnlyRes.body as ApiSuccessResponse<PaginatedGitHubRepositoriesResponse>).data.items.map(
          (r) => r.id,
        ),
      ).toEqual([idPublicActive]);

      // 2. Description-based search (case-insensitive) + deduplication across pages
      const descSearchRes = await request(edgeApp)
        .get(
          `/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories?search=OBSERVABILITY`,
        )
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(descSearchRes.status).toBe(200);
      expect(
        (descSearchRes.body as ApiSuccessResponse<PaginatedGitHubRepositoriesResponse>).data.items.map(
          (r) => r.id,
        ),
      ).toEqual([idPublicActive]);

      // 3. Requested page beyond available results keeps hasNextPage/hasPreviousPage consistent
      const beyondRangeRes = await request(edgeApp)
        .get(
          `/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories?limit=2&page=5`,
        )
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(beyondRangeRes.status).toBe(200);
      const beyondData = (
        beyondRangeRes.body as ApiSuccessResponse<PaginatedGitHubRepositoriesResponse>
      ).data;
      expect(beyondData.items).toEqual([]);
      expect(beyondData.pagination).toEqual({
        page: 5,
        limit: 2,
        total: 3,
        totalPages: 2,
        hasNextPage: false,
        hasPreviousPage: false,
      });

      const zeroMatchesPage2Res = await request(edgeApp)
        .get(
          `/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories?search=no-such-repo&page=2`,
        )
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(zeroMatchesPage2Res.status).toBe(200);
      expect(
        (zeroMatchesPage2Res.body as ApiSuccessResponse<PaginatedGitHubRepositoriesResponse>).data
          .pagination,
      ).toEqual({
        page: 2,
        limit: 20,
        total: 0,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      });

      // 4. Avoids unnecessary extra upstream call when collected >= total_count even with rel="next"
      const completeWithNextLinkFetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/access_tokens')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ token: shortToken, expires_at: '2026-12-07T12:00:00Z' }),
              { status: 201, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            `{"total_count":1,"repositories":[${buildRawRepoJsonItem({
              id: idPublicActive,
              name: 'single-repo',
            })}]}`,
            {
              status: 200,
              headers: {
                'content-type': 'application/json',
                link: '<https://api.github.com/installation/repositories?per_page=100&page=2>; rel="next"',
              },
            },
          ),
        );
      });
      const { app: stopEarlyApp } = buildConfiguredApp(completeWithNextLinkFetch);
      const stopEarlyRes = await request(stopEarlyApp)
        .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(stopEarlyRes.status).toBe(200);
      expect(completeWithNextLinkFetch).toHaveBeenCalledTimes(2); // 1 token + 1 page only
      expect(
        (stopEarlyRes.body as ApiSuccessResponse<PaginatedGitHubRepositoriesResponse>).data
          .discovery.truncated,
      ).toBe(false);

      // 5. Malformed Link header & non-advancing page links reject with 502 GITHUB_API_ERROR
      for (const badLink of [
        '<https://api.github.com/installation/repositories?page=notanint>; rel="next"',
        'malformed-no-brackets; rel="next"',
        '<https://api.github.com/installation/repositories?per_page=100&page=1>; rel="next"',
      ]) {
        const badLinkFetch = vi.fn<typeof fetch>((input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url.includes('/access_tokens')) {
            return Promise.resolve(
              new Response(
                JSON.stringify({ token: shortToken, expires_at: '2026-12-07T12:00:00Z' }),
                { status: 201, headers: { 'content-type': 'application/json' } },
              ),
            );
          }
          return Promise.resolve(
            new Response(
              `{"total_count":5,"repositories":[${buildRawRepoJsonItem({
                id: idPublicActive,
                name: 'bad-link-repo',
              })}]}`,
              {
                status: 200,
                headers: {
                  'content-type': 'application/json',
                  link: badLink,
                },
              },
            ),
          );
        });
        const { app: badLinkApp } = buildConfiguredApp(badLinkFetch);
        const badLinkRes = await request(badLinkApp)
          .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}/repositories`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(badLinkRes.status).toBe(502);
        expect((badLinkRes.body as ApiErrorResponse).error.code).toBe('GITHUB_API_ERROR');
      }
    });
  });
});

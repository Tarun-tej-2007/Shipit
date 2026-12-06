import crypto from 'node:crypto';
import type {
  ApiErrorResponse,
  ApiSuccessResponse,
  AuthResponse,
  GitHubInstallInitiationDTO,
  GitHubStatusDTO,
  GitHubVerifiedConnectionDTO,
} from '@shipit/shared';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import {
  createGitHubIntegration,
  FetchGitHubApiClient,
  GitHubOAuthService,
  InMemoryOAuthStateStore,
  parseGitHubEnv,
  RedisOAuthStateStore,
} from '../src/integrations/github/index.js';
import { sanitizeLoggedUrl } from '../src/middleware/requestLogger.js';
import { prisma } from '../src/repositories/prisma.js';
import { createRedisClient } from '../src/repositories/redis.js';

function generateTestRsaKey(): string {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  return privateKey;
}

function buildTestGitHubEnv(privateKey: string) {
  return parseGitHubEnv({
    GITHUB_APP_ID: '445566',
    GITHUB_APP_CLIENT_ID: 'Iv1.testclient445566',
    GITHUB_APP_CLIENT_SECRET: 'test-client-secret-do-not-leak',
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_APP_NAME: 'shipit-test-app',
    GITHUB_APP_WEBHOOK_SECRET: 'test-webhook-secret-do-not-leak',
    GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
  });
}

describe('GitHub App Installation Flow & Security (Phase 2.2.2)', () => {
  const createdUserIds: string[] = [];

  async function registerUser(prefix: string) {
    const app = createApp();
    const email = `${prefix}-${crypto.randomUUID()}@gh.shipit.local`;
    const res = await request(app).post('/api/v1/auth/register').send({
      name: `GH ${prefix}`,
      email,
      password: 'GitHubTestPassword123',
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

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await prisma.gitHubInstallation.deleteMany({
        where: { connectedByUserId: { in: createdUserIds } },
      });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  describe('Configuration & Production Redis Enforcement', () => {
    it('requires REDIS_URL in production when GitHub App integration is enabled', () => {
      const privateKey = generateTestRsaKey();

      expect(() =>
        parseEnv({
          NODE_ENV: 'production',
          API_PORT: '4000',
          CORS_ORIGIN: 'https://app.shipit.dev',
          DATABASE_URL: 'postgresql://shipit:pass@db:5432/shipit',
          JWT_ACCESS_SECRET: 'production_jwt_secret_key_at_least_32_characters',
          GITHUB_APP_ID: '445566',
          GITHUB_APP_CLIENT_ID: 'Iv1.testclient445566',
          GITHUB_APP_CLIENT_SECRET: 'test-client-secret-value',
          GITHUB_APP_PRIVATE_KEY: privateKey,
          GITHUB_APP_NAME: 'shipit-prod-app',
          GITHUB_APP_WEBHOOK_SECRET: 'test-webhook-secret-value',
          GITHUB_APP_CALLBACK_URL: 'https://api.shipit.dev/api/v1/github/callback',
        }),
      ).toThrow(/REDIS_URL/);

      expect(() => new InMemoryOAuthStateStore(true)).toThrow(/forbidden in production/i);
    });
  });

  describe('Initiation Authentication, Spoofing & Open-Redirect Prevention', () => {
    it('rejects unauthenticated requests to /status and /install with 401', async () => {
      const app = createApp();

      const statusRes = await request(app).get('/api/v1/github/status');
      expect(statusRes.status).toBe(401);

      const getInstallRes = await request(app).get('/api/v1/github/install');
      expect(getInstallRes.status).toBe(401);

      const postInstallRes = await request(app).post('/api/v1/github/install').send({});
      expect(postInstallRes.status).toBe(401);
    });

    it('generates secure state bound to authenticated user on GET (302) and POST (200) without leaking credentials', async () => {
      const user = await registerUser('init');
      const privateKey = generateTestRsaKey();
      const stateStore = new InMemoryOAuthStateStore(false);

      const integration = createGitHubIntegration(buildTestGitHubEnv(privateKey), {
        stateStore,
      });
      const app = createApp({ gitHubInstallationService: integration.installationService });

      const statusRes = await request(app)
        .get('/api/v1/github/status')
        .set('Authorization', `Bearer ${user.accessToken}`);
      expect(statusRes.status).toBe(200);
      expect((statusRes.body as ApiSuccessResponse<GitHubStatusDTO>).data).toEqual({
        configured: true,
        appName: 'shipit-test-app',
      });

      const getRes = await request(app)
        .get('/api/v1/github/install')
        .set('Authorization', `Bearer ${user.accessToken}`);
      expect(getRes.status).toBe(302);
      const headers = getRes.headers as Record<string, string | undefined>;
      const location = headers.location ?? '';
      expect(location).toMatch(/^https:\/\/github\.com\/apps\/shipit-test-app\/installations\/new\?state=/);

      const url = new URL(location);
      const state = url.searchParams.get('state') ?? '';
      expect(state.length).toBeGreaterThanOrEqual(32);
      expect(location).not.toContain(user.id);
      expect(location).not.toContain('client_secret');

      const consumed = await stateStore.consumeState(state);
      expect(consumed?.userId).toBe(user.id);

      const postRes = await request(app)
        .post('/api/v1/github/install')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({});
      expect(postRes.status).toBe(200);
      const postData = (postRes.body as ApiSuccessResponse<GitHubInstallInitiationDTO>).data;
      expect(postData.redirectUrl).toMatch(
        /^https:\/\/github\.com\/apps\/shipit-test-app\/installations\/new\?state=/,
      );
      expect(new Date(postData.expiresAt).getTime()).toBeGreaterThan(Date.now());
    });

    it('rejects request-body userId spoofing and disallowed open-redirect query parameters', async () => {
      const user = await registerUser('spoof');
      const victimId = crypto.randomUUID();
      const privateKey = generateTestRsaKey();
      const stateStore = new InMemoryOAuthStateStore(false);
      const integration = createGitHubIntegration(buildTestGitHubEnv(privateKey), { stateStore });
      const app = createApp({ gitHubInstallationService: integration.installationService });

      const bodySpoof = await request(app)
        .post('/api/v1/github/install')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({ userId: victimId });
      expect(bodySpoof.status).toBe(400);

      for (const param of ['redirect=https://evil.com', 'next=//evil.com', `userId=${victimId}`]) {
        const querySpoof = await request(app)
          .get(`/api/v1/github/install?${param}`)
          .set('Authorization', `Bearer ${user.accessToken}`);
        expect(querySpoof.status).toBe(400);
        expect((querySpoof.body as ApiErrorResponse).error.code).toBe('INVALID_REDIRECT_PARAMETER');

        const cbSpoof = await request(app).get(
          `/api/v1/github/callback?code=abc&state=${'a'.repeat(40)}&installation_id=123&${param}`,
        );
        expect(cbSpoof.status).toBe(400);
        expect((cbSpoof.body as ApiErrorResponse).error.code).toBe('INVALID_REDIRECT_PARAMETER');
      }
    });
  });

  describe('Callback Validation, State Expiration, Replay & Concurrent Replay', () => {
    function buildMockedFlow(options: {
      privateKey?: string;
      stateStore?: InMemoryOAuthStateStore | RedisOAuthStateStore;
      oauthFetch?: typeof fetch;
      apiFetch?: typeof fetch;
      installationId?: number;
    } = {}) {
      const privateKey = options.privateKey ?? generateTestRsaKey();
      const githubEnv = buildTestGitHubEnv(privateKey);
      const stateStore = options.stateStore ?? new InMemoryOAuthStateStore(false);
      const installationId = options.installationId ?? 778899;

      const defaultOAuthFetch: typeof fetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              access_token: 'ghu_mockedUserAccessToken123456',
              token_type: 'bearer',
              scope: '',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        ),
      );

      const defaultApiFetch: typeof fetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/user')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: 10101,
                login: 'octocat-dev',
                avatar_url: 'https://avatars.githubusercontent.com/u/10101?v=4',
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          );
        }

        if (url.includes('/user/installations')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                total_count: 1,
                installations: [
                  {
                    id: installationId,
                    app_id: 445566,
                    account: { id: 90001, login: 'octocat-org', type: 'Organization' },
                    repository_selection: 'selected',
                    target_type: 'Organization',
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          );
        }

        return Promise.resolve(new Response('Not found', { status: 404 }));
      });

      const oauthProvider = new GitHubOAuthService(githubEnv.config, {
        fetchFn: options.oauthFetch ?? defaultOAuthFetch,
      });
      const apiClient = new FetchGitHubApiClient({
        fetchFn: options.apiFetch ?? defaultApiFetch,
      });

      const integration = createGitHubIntegration(githubEnv, {
        stateStore,
        oauthProvider,
        apiClient,
      });

      const app = createApp({ gitHubInstallationService: integration.installationService });
      return { app, integration, stateStore, githubEnv };
    }

    it('rejects missing, invalid, malformed, and expired callback parameters and states', async () => {
      const { app, stateStore } = buildMockedFlow();

      // Missing state
      const missingState = await request(app).get(
        '/api/v1/github/callback?code=oauth_code_123&installation_id=778899',
      );
      expect(missingState.status).toBe(400);
      expect((missingState.body as ApiErrorResponse).error.code).toBe('VALIDATION_ERROR');

      // Missing code
      const missingCode = await request(app).get(
        `/api/v1/github/callback?state=${'a'.repeat(40)}&installation_id=778899`,
      );
      expect(missingCode.status).toBe(400);
      expect((missingCode.body as ApiErrorResponse).error.code).toBe('VALIDATION_ERROR');

      // Malformed installation_id
      const badInstallation = await request(app).get(
        `/api/v1/github/callback?code=oauth_code_123&state=${'a'.repeat(40)}&installation_id=not-a-num`,
      );
      expect(badInstallation.status).toBe(400);

      // Unknown state
      const unknownState = await request(app).get(
        `/api/v1/github/callback?code=oauth_code_123&state=${crypto.randomBytes(32).toString('base64url')}&installation_id=778899`,
      );
      expect(unknownState.status).toBe(400);
      expect((unknownState.body as ApiErrorResponse).error.code).toBe(
        'INVALID_OR_EXPIRED_OAUTH_STATE',
      );

      // Expired state
      const user = await registerUser('expired');
      const { state: expiredState } = await stateStore.createState(user.id, -1);
      const expiredRes = await request(app).get(
        `/api/v1/github/callback?code=oauth_code_123&state=${encodeURIComponent(expiredState)}&installation_id=778899`,
      );
      expect(expiredRes.status).toBe(400);
      expect((expiredRes.body as ApiErrorResponse).error.code).toBe(
        'INVALID_OR_EXPIRED_OAUTH_STATE',
      );
    });

    it('handles OAuth denial and consumes state so denied state cannot be replayed', async () => {
      const user = await registerUser('denied');
      const { app, stateStore } = buildMockedFlow();
      const { state } = await stateStore.createState(user.id);

      const deniedRes = await request(app).get(
        `/api/v1/github/callback?error=access_denied&error_description=User+cancelled&state=${encodeURIComponent(state)}`,
      );
      expect(deniedRes.status).toBe(400);
      expect((deniedRes.body as ApiErrorResponse).error.code).toBe('GITHUB_OAUTH_DENIED');

      // State was consumed on denial and cannot be replayed
      const replayAfterDenial = await request(app).get(
        `/api/v1/github/callback?code=oauth_code_123&state=${encodeURIComponent(state)}&installation_id=778899`,
      );
      expect(replayAfterDenial.status).toBe(400);
      expect((replayAfterDenial.body as ApiErrorResponse).error.code).toBe(
        'INVALID_OR_EXPIRED_OAUTH_STATE',
      );
    });

    it('completes OAuth exchange, verifies identity + installation ownership, prevents replay, and never leaks tokens', async () => {
      const user = await registerUser('success');
      const { app } = buildMockedFlow();

      const initRes = await request(app)
        .post('/api/v1/github/install')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({});
      expect(initRes.status).toBe(200);
      const installUrl = new URL(
        (initRes.body as ApiSuccessResponse<GitHubInstallInitiationDTO>).data.redirectUrl,
      );
      const state = installUrl.searchParams.get('state') ?? '';

      const callbackRes = await request(app).get(
        `/api/v1/github/callback?code=oauth_temp_code_999&state=${encodeURIComponent(state)}&installation_id=778899&setup_action=install`,
      );
      expect(callbackRes.status).toBe(200);

      const body = callbackRes.body as ApiSuccessResponse<GitHubVerifiedConnectionDTO>;
      expect(body.data).toEqual({
        connected: true,
        shipitUserId: user.id,
        setupAction: 'install',
        githubUser: {
          id: '10101',
          login: 'octocat-dev',
          avatarUrl: 'https://avatars.githubusercontent.com/u/10101?v=4',
        },
        installation: {
          id: '778899',
          accountLogin: 'octocat-org',
          accountType: 'Organization',
          repositorySelection: 'selected',
        },
      });

      const serializedResponse = JSON.stringify(callbackRes.body);
      expect(serializedResponse).not.toContain('ghu_mockedUserAccessToken123456');
      expect(serializedResponse).not.toContain('test-client-secret-do-not-leak');
      expect(serializedResponse).not.toContain('BEGIN RSA PRIVATE KEY');

      // Sequential replay fails
      const replayRes = await request(app).get(
        `/api/v1/github/callback?code=oauth_temp_code_999&state=${encodeURIComponent(state)}&installation_id=778899`,
      );
      expect(replayRes.status).toBe(400);
      expect((replayRes.body as ApiErrorResponse).error.code).toBe(
        'INVALID_OR_EXPIRED_OAUTH_STATE',
      );
    });

    it('redirects HTML browser clients only to fixed frontend /settings URL (no open redirect)', async () => {
      const user = await registerUser('html-redirect');
      const { app, stateStore } = buildMockedFlow({ installationId: 778900 });
      const { state } = await stateStore.createState(user.id);

      const res = await request(app)
        .get(
          `/api/v1/github/callback?code=oauth_code&state=${encodeURIComponent(state)}&installation_id=778900`,
        )
        .set('Accept', 'text/html,application/xhtml+xml');

      expect(res.status).toBe(302);
      const headers = res.headers as Record<string, string | undefined>;
      const location = headers.location ?? '';
      expect(location.startsWith('http://localhost:5173/settings?')).toBe(true);
      const redirectUrl = new URL(location);
      expect(redirectUrl.searchParams.get('github')).toBe('connected');
      expect(redirectUrl.searchParams.get('installation_id')).toBe('778900');
      expect(redirectUrl.searchParams.get('github_login')).toBe('octocat-dev');
    });

    it('prevents concurrent callback replay so only one parallel request succeeds', async () => {
      const user = await registerUser('conc-replay');
      const oauthFetchSpy = vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              access_token: 'ghu_mockedConcurrentToken123',
              token_type: 'bearer',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        ),
      );

      const { app, stateStore } = buildMockedFlow({
        oauthFetch: oauthFetchSpy,
        installationId: 778901,
      });
      const { state } = await stateStore.createState(user.id);

      const [res1, res2] = await Promise.all([
        request(app).get(
          `/api/v1/github/callback?code=oauth_code_1&state=${encodeURIComponent(state)}&installation_id=778901`,
        ),
        request(app).get(
          `/api/v1/github/callback?code=oauth_code_1&state=${encodeURIComponent(state)}&installation_id=778901`,
        ),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 400]);
      expect(oauthFetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Installation Ownership Failure, OAuth/API Failures & Secret Redaction', () => {
    it('rejects spoofed installation_id not belonging to the authenticated GitHub user with 403', async () => {
      const user = await registerUser('spoof-inst');
      const privateKey = generateTestRsaKey();
      const githubEnv = buildTestGitHubEnv(privateKey);
      const stateStore = new InMemoryOAuthStateStore(false);

      const oauthFetch: typeof fetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ access_token: 'ghu_userToken999', token_type: 'bearer' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );

      const apiFetch: typeof fetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/user')) {
          return Promise.resolve(
            new Response(JSON.stringify({ id: 202, login: 'attacker-gh' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              total_count: 1,
              installations: [
                {
                  id: 111222, // Attacker only owns 111222, NOT 999999
                  app_id: 445566,
                  account: { id: 90002, login: 'attacker-gh', type: 'User' },
                  repository_selection: 'all',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      });

      const integration = createGitHubIntegration(githubEnv, {
        stateStore,
        oauthProvider: new GitHubOAuthService(githubEnv.config, { fetchFn: oauthFetch }),
        apiClient: new FetchGitHubApiClient({ fetchFn: apiFetch }),
      });
      const app = createApp({ gitHubInstallationService: integration.installationService });

      const { state } = await stateStore.createState(user.id);
      const spoofedRes = await request(app).get(
        `/api/v1/github/callback?code=valid_code&state=${encodeURIComponent(state)}&installation_id=999999`,
      );

      expect(spoofedRes.status).toBe(403);
      expect((spoofedRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_OWNED',
      );
    });

    it('handles OAuth exchange failure and GitHub API failure without leaking secrets or codes', async () => {
      const user = await registerUser('failures');
      const privateKey = generateTestRsaKey();
      const githubEnv = buildTestGitHubEnv(privateKey);
      const stateStore = new InMemoryOAuthStateStore(false);
      const secretCode = 'secret_oauth_code_12345';

      const failingOAuthFetch: typeof fetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: 'bad_verification_code',
              error_description: `Code ${secretCode} with secret test-client-secret-do-not-leak is invalid`,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        ),
      );

      const integration1 = createGitHubIntegration(githubEnv, {
        stateStore,
        oauthProvider: new GitHubOAuthService(githubEnv.config, { fetchFn: failingOAuthFetch }),
      });
      const app1 = createApp({ gitHubInstallationService: integration1.installationService });

      const { state: state1 } = await stateStore.createState(user.id);
      const oauthFailRes = await request(app1).get(
        `/api/v1/github/callback?code=${secretCode}&state=${encodeURIComponent(state1)}&installation_id=778899`,
      );

      expect(oauthFailRes.status).toBe(502);
      expect((oauthFailRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_OAUTH_EXCHANGE_FAILED',
      );
      const failText = JSON.stringify(oauthFailRes.body);
      expect(failText).not.toContain(secretCode);
      expect(failText).not.toContain('test-client-secret-do-not-leak');

      // GitHub /user API failure redacts bearer token
      const secretToken = 'ghu_secretTokenShouldNeverLeak';
      const okOAuthFetch: typeof fetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ access_token: secretToken, token_type: 'bearer' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );
      const failingApiFetch: typeof fetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ message: `Bad credentials Bearer ${secretToken}` }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );

      const integration2 = createGitHubIntegration(githubEnv, {
        stateStore,
        oauthProvider: new GitHubOAuthService(githubEnv.config, { fetchFn: okOAuthFetch }),
        apiClient: new FetchGitHubApiClient({ fetchFn: failingApiFetch }),
      });
      const app2 = createApp({ gitHubInstallationService: integration2.installationService });

      const { state: state2 } = await stateStore.createState(user.id);
      const apiFailRes = await request(app2).get(
        `/api/v1/github/callback?code=code_ok&state=${encodeURIComponent(state2)}&installation_id=778899`,
      );

      expect(apiFailRes.status).toBe(401);
      expect((apiFailRes.body as ApiErrorResponse).error.code).toBe('GITHUB_API_ERROR');
      expect(JSON.stringify(apiFailRes.body)).not.toContain(secretToken);

      // Request logger URL sanitization redacts code and state query params
      const sanitizedUrl = sanitizeLoggedUrl(
        `/api/v1/github/callback?code=${secretCode}&state=${state2}&installation_id=778899`,
      );
      expect(sanitizedUrl).not.toContain(secretCode);
      expect(sanitizedUrl).not.toContain(state2);
      expect(sanitizedUrl).toContain('code=[REDACTED]');
      expect(sanitizedUrl).toContain('state=[REDACTED]');
    });

    it('preserves >53-bit GitHub numeric IDs end-to-end across HTTP JSON parsing, callback query, and DTO output', async () => {
      const user = await registerUser('precision64');
      const privateKey = generateTestRsaKey();
      const githubEnv = buildTestGitHubEnv(privateKey);
      if (!githubEnv.enabled || !githubEnv.config) {
        throw new Error('Expected test GitHub env to be enabled');
      }

      const largeUserId = '9007199254740993'; // Number.MAX_SAFE_INTEGER + 2 (JSON.parse would round to ...992)
      const largeInstallationId = '9007199254740999'; // JSON.parse would round to ...1000
      const maxSafeAccountId = String(Number.MAX_SAFE_INTEGER); // 9007199254740991

      const oauthFetchFn: typeof fetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              access_token: 'ghu_precisionToken123456',
              token_type: 'bearer',
              scope: '',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        ),
      );

      const rawApiFetchFn = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/user')) {
          return Promise.resolve(
            new Response(
              `{"id":${largeUserId},"login":"precision-octocat","avatar_url":null}`,
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        if (url.includes('/user/installations')) {
          return Promise.resolve(
            new Response(
              `{"total_count":1,"installations":[{"id":${largeInstallationId},"app_id":${githubEnv.config.appId},"account":{"id":${maxSafeAccountId},"login":"precision-org","type":"Organization"},"repository_selection":"selected"}]}`,
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(new Response('Not Found', { status: 404 }));
      });

      const stateStore = new InMemoryOAuthStateStore(false);
      const integration = createGitHubIntegration(githubEnv, {
        stateStore,
        oauthProvider: new GitHubOAuthService(githubEnv.config, { fetchFn: oauthFetchFn }),
        apiClient: new FetchGitHubApiClient({ fetchFn: rawApiFetchFn }),
      });
      const app = createApp({ gitHubInstallationService: integration.installationService });

      const { state } = await stateStore.createState(user.id);
      const res = await request(app).get(
        `/api/v1/github/callback?code=oauth_precision&state=${encodeURIComponent(state)}&installation_id=${largeInstallationId}&setup_action=install`,
      );

      expect(res.status).toBe(200);
      const body = res.body as ApiSuccessResponse<GitHubVerifiedConnectionDTO>;
      expect(body.data.githubUser.id).toBe(largeUserId);
      expect(body.data.installation.id).toBe(largeInstallationId);
      expect(typeof body.data.githubUser.id).toBe('string');
      expect(typeof body.data.installation.id).toBe('string');

      // Overflow past signed 64-bit PostgreSQL BIGINT is rejected cleanly
      const { state: overflowState } = await stateStore.createState(user.id);
      const overflowRes = await request(app).get(
        `/api/v1/github/callback?code=oauth_overflow&state=${encodeURIComponent(overflowState)}&installation_id=9223372036854775808`,
      );
      expect(overflowRes.status).toBe(400);
    });
  });

  const testRedisUrl = process.env.TEST_REDIS_URL ?? '';
  describe.skipIf(!testRedisUrl)('RedisOAuthStateStore Integration (Real Redis)', () => {
    it('stores hashed state with TTL and atomically prevents concurrent replay via GETDEL', async () => {
      const redis = createRedisClient(testRedisUrl);
      const store = new RedisOAuthStateStore(redis, 60);
      const userId = crypto.randomUUID();

      try {
        const { state } = await store.createState(userId);
        const rawKeys = await redis.keys(`*${state}*`);
        expect(rawKeys).toHaveLength(0); // Raw state is never used as a Redis key

        const [first, second] = await Promise.all([
          store.consumeState(state),
          store.consumeState(state),
        ]);

        const consumedResults = [first, second].filter((r) => r !== null);
        expect(consumedResults).toHaveLength(1);
        expect(consumedResults[0]?.userId).toBe(userId);

        // TTL expiration test
        const { state: shortState } = await store.createState(userId, 1);
        await new Promise((resolve) => setTimeout(resolve, 1150));
        expect(await store.consumeState(shortState)).toBeNull();
      } finally {
        await redis.quit();
      }
    });
  });
});

import crypto from 'node:crypto';
import type {
  ApiErrorResponse,
  ApiSuccessResponse,
  AuthResponse,
  GitHubVerifiedConnectionDTO,
} from '@shipit/shared';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import {
  createGitHubIntegration,
  FetchGitHubApiClient,
  GitHubInstallationConflictError,
  GitHubOAuthService,
  InMemoryOAuthStateStore,
  parseGitHubEnv,
} from '../src/integrations/github/index.js';
import {
  gitHubInstallationRepository,
  type GitHubInstallationRepository,
} from '../src/repositories/githubInstallation.repository.js';
import { prisma } from '../src/repositories/prisma.js';

function generateTestRsaKey(): string {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  return privateKey;
}

function buildTestGitHubEnv(privateKey: string, appId = '556677') {
  return parseGitHubEnv({
    GITHUB_APP_ID: appId,
    GITHUB_APP_CLIENT_ID: 'Iv1.persisttest556677',
    GITHUB_APP_CLIENT_SECRET: 'persist-test-client-secret-do-not-leak',
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_APP_NAME: 'shipit-persist-test-app',
    GITHUB_APP_WEBHOOK_SECRET: 'persist-test-webhook-secret-do-not-leak',
    GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
  });
}

function createUniqueBigIntId(): bigint {
  // Deterministic positive >53-bit 62-bit ID range avoiding collisions across parallel/repeated test runs
  const base = 9007199254740993n;
  const offset = BigInt(crypto.randomInt(10, 1_000_000_000));
  return base + offset;
}

interface MockGitHubPayloadOptions {
  readonly installationId: string;
  readonly appId: string;
  readonly accountId: string;
  readonly accountLogin: string;
  readonly accountType: 'User' | 'Organization';
  readonly targetType?: string;
  readonly repositorySelection?: string;
  readonly permissions?: Record<string, string>;
  readonly suspendedAt?: string | null;
  readonly githubUserId: string;
  readonly githubUserLogin: string;
  readonly accessToken?: string;
}

describe('Phase 2.2.3.2 — GitHub Installation Persistence, Ownership & Concurrency', () => {
  const createdUserIds: string[] = [];
  const createdInstallationIds: bigint[] = [];
  const rsaKey = generateTestRsaKey();

  async function registerUser(prefix: string) {
    const app = createApp();
    const email = `${prefix}-${crypto.randomUUID()}@ghpersist.shipit.local`;
    const res = await request(app).post('/api/v1/auth/register').send({
      name: `GH Persist ${prefix}`,
      email,
      password: 'PersistTestPassword123',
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

  function buildCallbackApp(
    payloadProvider: () => MockGitHubPayloadOptions,
    options?: {
      appId?: string;
      installationRepository?: GitHubInstallationRepository;
      forceApiStatus?: number;
    },
  ) {
    const githubEnv = buildTestGitHubEnv(rsaKey, options?.appId ?? '556677');
    const stateStore = new InMemoryOAuthStateStore(false);

    const oauthFetch = vi.fn<typeof fetch>(() => {
      const payload = payloadProvider();
      return Promise.resolve(
        new Response(
          JSON.stringify({
            access_token: payload.accessToken ?? 'ghu_transientAccessTokenSecret999',
            token_type: 'bearer',
            scope: '',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });

    const apiFetch = vi.fn<typeof fetch>((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const payload = payloadProvider();

      if (options?.forceApiStatus && options.forceApiStatus >= 400) {
        return Promise.resolve(
          new Response(JSON.stringify({ message: 'GitHub upstream rejected request' }), {
            status: options.forceApiStatus,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }

      if (url.endsWith('/user')) {
        return Promise.resolve(
          new Response(
            `{"id":${payload.githubUserId},"login":${JSON.stringify(payload.githubUserLogin)},"avatar_url":"https://avatars.githubusercontent.com/u/1?v=4"}`,
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }

      if (url.includes('/user/installations')) {
        const permissionsJson = JSON.stringify(payload.permissions ?? { contents: 'read' });
        const suspendedJson = JSON.stringify(payload.suspendedAt ?? null);
        const rawJson = `{"total_count":1,"installations":[{"id":${payload.installationId},"app_id":${payload.appId},"account":{"id":${payload.accountId},"login":${JSON.stringify(payload.accountLogin)},"type":${JSON.stringify(payload.accountType)}},"target_type":${JSON.stringify(payload.targetType ?? payload.accountType)},"repository_selection":${JSON.stringify(payload.repositorySelection ?? 'selected')},"permissions":${permissionsJson},"suspended_at":${suspendedJson}}]}`;
        return Promise.resolve(
          new Response(rawJson, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }

      return Promise.resolve(new Response('Not found', { status: 404 }));
    });

    const integration = createGitHubIntegration(githubEnv, {
      stateStore,
      oauthProvider: new GitHubOAuthService(githubEnv.config, { fetchFn: oauthFetch }),
      apiClient: new FetchGitHubApiClient({ fetchFn: apiFetch }),
      installationRepository: options?.installationRepository,
    });

    return {
      app: createApp({ gitHubInstallationService: integration.installationService }),
      stateStore,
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

  describe('Successful Persistence & Retrieval', () => {
    it('persists verified GitHub installation with exact BigInt IDs, metadata, ACTIVE status, and zero secret persistence', async () => {
      const user = await registerUser('persist-success');
      const installationId = createUniqueBigIntId();
      const accountId = createUniqueBigIntId();
      const githubUserId = createUniqueBigIntId();
      createdInstallationIds.push(installationId);

      const secretToken = 'ghu_neverPersistThisToken12345';
      const { app, stateStore } = buildCallbackApp(() => ({
        installationId: installationId.toString(),
        appId: '556677',
        accountId: accountId.toString(),
        accountLogin: 'shipit-verified-org',
        accountType: 'Organization',
        targetType: 'Organization',
        repositorySelection: 'selected',
        permissions: { contents: 'read', metadata: 'read', pull_requests: 'write' },
        suspendedAt: null,
        githubUserId: githubUserId.toString(),
        githubUserLogin: 'octocat-verified',
        accessToken: secretToken,
      }));

      const { state } = await stateStore.createState(user.id);
      const res = await request(app).get(
        `/api/v1/github/callback?code=oauth_code_persist&state=${encodeURIComponent(state)}&installation_id=${installationId.toString()}&setup_action=install`,
      );

      expect(res.status).toBe(200);
      const body = res.body as ApiSuccessResponse<GitHubVerifiedConnectionDTO>;
      expect(body.data.connected).toBe(true);
      expect(body.data.shipitUserId).toBe(user.id);
      expect(body.data.githubUser.id).toBe(githubUserId.toString());
      expect(body.data.installation.id).toBe(installationId.toString());

      const rows = await prisma.gitHubInstallation.findMany({
        where: { githubInstallationId: installationId },
      });
      expect(rows).toHaveLength(1);

      const persisted = rows[0]!;
      expect(persisted.githubInstallationId).toBe(installationId);
      expect(persisted.appId).toBe(556677n);
      expect(persisted.accountId).toBe(accountId);
      expect(persisted.accountLogin).toBe('shipit-verified-org');
      expect(persisted.accountType).toBe('ORGANIZATION');
      expect(persisted.targetType).toBe('Organization');
      expect(persisted.repositorySelection).toBe('selected');
      expect(persisted.permissions).toEqual({
        contents: 'read',
        metadata: 'read',
        pull_requests: 'write',
      });
      expect(persisted.status).toBe('ACTIVE');
      expect(persisted.connectedByUserId).toBe(user.id);
      expect(persisted.connectedGithubUserId).toBe(githubUserId);
      expect(persisted.connectedGithubLogin).toBe('octocat-verified');
      expect(persisted.suspendedAt).toBeNull();
      expect(persisted.disconnectedAt).toBeNull();
      expect(persisted.uninstalledAt).toBeNull();

      // Repository lookup helpers
      const byUuid = await gitHubInstallationRepository.findById(persisted.id);
      const byGitHubId = await gitHubInstallationRepository.findByGitHubInstallationId(installationId);
      const byUser = await gitHubInstallationRepository.findByUserId(user.id);
      expect(byUuid?.id).toBe(persisted.id);
      expect(byGitHubId?.id).toBe(persisted.id);
      expect(byUser.some((item) => item.id === persisted.id)).toBe(true);

      // Verify neither DB row nor API response holds transient tokens or secrets
      expect(
        JSON.stringify(persisted, (_k: string, v: unknown): unknown =>
          typeof v === 'bigint' ? v.toString() : v,
        ),
      ).not.toContain(secretToken);
      expect(JSON.stringify(body)).not.toContain(secretToken);
      expect(JSON.stringify(body)).not.toContain('persist-test-client-secret');
    });
  });

  describe('Idempotency & Re-Installation Refresh', () => {
    it('updates verified metadata in place for same owner without creating duplicates and reactivates disconnected state', async () => {
      const user = await registerUser('persist-idempotent');
      const installationId = createUniqueBigIntId();
      const accountId = createUniqueBigIntId();
      const githubUserId = createUniqueBigIntId();
      createdInstallationIds.push(installationId);

      let currentPayload: MockGitHubPayloadOptions = {
        installationId: installationId.toString(),
        appId: '556677',
        accountId: accountId.toString(),
        accountLogin: 'initial-org-login',
        accountType: 'Organization',
        repositorySelection: 'selected',
        permissions: { metadata: 'read' },
        githubUserId: githubUserId.toString(),
        githubUserLogin: 'initial-user',
      };

      const { app, stateStore } = buildCallbackApp(() => currentPayload);

      const { state: state1 } = await stateStore.createState(user.id);
      const firstRes = await request(app).get(
        `/api/v1/github/callback?code=code_1&state=${encodeURIComponent(state1)}&installation_id=${installationId.toString()}`,
      );
      expect(firstRes.status).toBe(200);

      const firstRow = await gitHubInstallationRepository.findByGitHubInstallationId(installationId);
      expect(firstRow).not.toBeNull();

      // Transition lifecycle to DISCONNECTED to verify same-owner re-verification reactivates it
      const disconnectedTime = new Date('2026-12-05T12:00:00.000Z');
      await gitHubInstallationRepository.updateLifecycle(firstRow!.id, {
        status: 'DISCONNECTED',
        disconnectedAt: disconnectedTime,
      });

      currentPayload = {
        ...currentPayload,
        accountLogin: 'renamed-org-login',
        repositorySelection: 'all',
        permissions: { contents: 'write', metadata: 'read', issues: 'read' },
        githubUserLogin: 'renamed-user',
      };

      const { state: state2 } = await stateStore.createState(user.id);
      const secondRes = await request(app).get(
        `/api/v1/github/callback?code=code_2&state=${encodeURIComponent(state2)}&installation_id=${installationId.toString()}&setup_action=update`,
      );
      expect(secondRes.status).toBe(200);

      const rowsAfter = await prisma.gitHubInstallation.findMany({
        where: { githubInstallationId: installationId },
      });
      expect(rowsAfter).toHaveLength(1);

      const updated = rowsAfter[0]!;
      expect(updated.id).toBe(firstRow!.id);
      expect(updated.connectedByUserId).toBe(user.id);
      expect(updated.accountLogin).toBe('renamed-org-login');
      expect(updated.repositorySelection).toBe('all');
      expect(updated.permissions).toEqual({
        contents: 'write',
        metadata: 'read',
        issues: 'read',
      });
      expect(updated.connectedGithubLogin).toBe('renamed-user');
      expect(updated.status).toBe('ACTIVE');
      expect(updated.disconnectedAt).toBeNull();
      expect(updated.uninstalledAt).toBeNull();
    });
  });

  describe('Lifecycle & Suspension State Consistency', () => {
    it('persists new suspended installation with SUSPENDED status, exact suspendedAt, and null disconnect/uninstall timestamps', async () => {
      const owner = await registerUser('persist-suspended-new');
      const otherUser = await registerUser('persist-suspended-other');
      const installationId = createUniqueBigIntId();
      const accountId = createUniqueBigIntId();
      const githubUserId = createUniqueBigIntId();
      createdInstallationIds.push(installationId);

      const suspendedIso = '2026-12-06T10:15:30.000Z';
      let currentPayload: MockGitHubPayloadOptions = {
        installationId: installationId.toString(),
        appId: '556677',
        accountId: accountId.toString(),
        accountLogin: 'suspended-org',
        accountType: 'Organization',
        repositorySelection: 'selected',
        permissions: { metadata: 'read' },
        suspendedAt: suspendedIso,
        githubUserId: githubUserId.toString(),
        githubUserLogin: 'suspended-owner-gh',
      };

      const { app, stateStore } = buildCallbackApp(() => currentPayload);

      // 1. New suspended installation must persist as SUSPENDED (not ACTIVE)
      const { state: s1 } = await stateStore.createState(owner.id);
      const res1 = await request(app).get(
        `/api/v1/github/callback?code=susp_new&state=${encodeURIComponent(s1)}&installation_id=${installationId.toString()}`,
      );
      expect(res1.status).toBe(200);

      const row1 = await gitHubInstallationRepository.findByGitHubInstallationId(installationId);
      expect(row1?.status).toBe('SUSPENDED');
      expect(row1?.suspendedAt?.toISOString()).toBe(suspendedIso);
      expect(row1?.disconnectedAt).toBeNull();
      expect(row1?.uninstalledAt).toBeNull();

      // Ownership conflict against a suspended installation still rejects without mutating record
      const { state: conflictState } = await stateStore.createState(otherUser.id);
      const conflictRes = await request(app).get(
        `/api/v1/github/callback?code=susp_conflict&state=${encodeURIComponent(conflictState)}&installation_id=${installationId.toString()}`,
      );
      expect(conflictRes.status).toBe(409);
      expect((conflictRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_OWNERSHIP_CONFLICT',
      );
      const afterConflict =
        await gitHubInstallationRepository.findByGitHubInstallationId(installationId);
      expect(afterConflict?.connectedByUserId).toBe(owner.id);
      expect(afterConflict?.status).toBe('SUSPENDED');
      expect(afterConflict?.suspendedAt?.toISOString()).toBe(suspendedIso);

      // 2. Existing suspended installation becomes ACTIVE after verified unsuspension
      currentPayload = {
        ...currentPayload,
        suspendedAt: null,
      };
      const { state: s2 } = await stateStore.createState(owner.id);
      const res2 = await request(app).get(
        `/api/v1/github/callback?code=unsusp&state=${encodeURIComponent(s2)}&installation_id=${installationId.toString()}`,
      );
      expect(res2.status).toBe(200);

      const row2 = await gitHubInstallationRepository.findByGitHubInstallationId(installationId);
      expect(row2?.id).toBe(row1?.id);
      expect(row2?.status).toBe('ACTIVE');
      expect(row2?.suspendedAt).toBeNull();
      expect(row2?.disconnectedAt).toBeNull();
      expect(row2?.uninstalledAt).toBeNull();

      // 3. Existing active installation becomes SUSPENDED if GitHub reports suspended_at
      const resuspendedIso = '2026-12-06T14:45:00.000Z';
      currentPayload = {
        ...currentPayload,
        suspendedAt: resuspendedIso,
      };
      const { state: s3 } = await stateStore.createState(owner.id);
      const res3 = await request(app).get(
        `/api/v1/github/callback?code=resusp&state=${encodeURIComponent(s3)}&installation_id=${installationId.toString()}`,
      );
      expect(res3.status).toBe(200);

      const row3 = await gitHubInstallationRepository.findByGitHubInstallationId(installationId);
      expect(row3?.id).toBe(row1?.id);
      expect(row3?.status).toBe('SUSPENDED');
      expect(row3?.suspendedAt?.toISOString()).toBe(resuspendedIso);
      expect(row3?.disconnectedAt).toBeNull();
      expect(row3?.uninstalledAt).toBeNull();

      // 4. Same-owner reinstall after disconnection preserves suspended state if still suspended
      await gitHubInstallationRepository.updateLifecycle(row3!.id, {
        status: 'DISCONNECTED',
        disconnectedAt: new Date('2026-12-06T15:00:00.000Z'),
      });
      const { state: s4 } = await stateStore.createState(owner.id);
      const res4 = await request(app).get(
        `/api/v1/github/callback?code=reinstall_susp&state=${encodeURIComponent(s4)}&installation_id=${installationId.toString()}`,
      );
      expect(res4.status).toBe(200);

      const row4 = await gitHubInstallationRepository.findByGitHubInstallationId(installationId);
      expect(row4?.id).toBe(row1?.id);
      expect(row4?.status).toBe('SUSPENDED');
      expect(row4?.suspendedAt?.toISOString()).toBe(resuspendedIso);
      expect(row4?.disconnectedAt).toBeNull();
      expect(row4?.uninstalledAt).toBeNull();
    });
  });

  describe('Strict Ownership Enforcement', () => {
    it('rejects another ShipIt user claiming an active or disconnected installation without mutating original record', async () => {
      const owner = await registerUser('persist-owner');
      const attacker = await registerUser('persist-intruder');
      const installationId = createUniqueBigIntId();
      const accountId = createUniqueBigIntId();
      const ownerGhUserId = createUniqueBigIntId();
      const attackerGhUserId = createUniqueBigIntId();
      createdInstallationIds.push(installationId);

      let activeActorPayload: MockGitHubPayloadOptions = {
        installationId: installationId.toString(),
        appId: '556677',
        accountId: accountId.toString(),
        accountLogin: 'protected-org',
        accountType: 'Organization',
        repositorySelection: 'selected',
        permissions: { contents: 'read' },
        githubUserId: ownerGhUserId.toString(),
        githubUserLogin: 'owner-gh',
      };

      const { app, stateStore } = buildCallbackApp(() => activeActorPayload);

      const { state: ownerState } = await stateStore.createState(owner.id);
      const ownerRes = await request(app).get(
        `/api/v1/github/callback?code=owner_code&state=${encodeURIComponent(ownerState)}&installation_id=${installationId.toString()}`,
      );
      expect(ownerRes.status).toBe(200);

      // Attacker connects under their own ShipIt account (and even gets GitHub installation membership)
      activeActorPayload = {
        ...activeActorPayload,
        accountLogin: 'intruder-mutated-org',
        repositorySelection: 'all',
        permissions: { admin: 'write' },
        githubUserId: attackerGhUserId.toString(),
        githubUserLogin: 'attacker-gh',
      };

      const { state: attackerState1 } = await stateStore.createState(attacker.id);
      const conflictRes1 = await request(app).get(
        `/api/v1/github/callback?code=atk_code_1&state=${encodeURIComponent(attackerState1)}&installation_id=${installationId.toString()}`,
      );
      expect(conflictRes1.status).toBe(409);
      const conflictBody1 = conflictRes1.body as ApiErrorResponse;
      expect(conflictBody1.error.code).toBe('GITHUB_INSTALLATION_OWNERSHIP_CONFLICT');
      expect(conflictBody1.error.message).not.toContain(owner.id);
      expect(conflictBody1.error.message).not.toContain('owner-gh');

      // Mark installation DISCONNECTED and UNINSTALLED; another user still cannot silently claim it
      const existing = await gitHubInstallationRepository.findByGitHubInstallationId(installationId);
      const disconnectedAt = new Date('2026-12-06T01:00:00.000Z');
      await gitHubInstallationRepository.updateLifecycle(existing!.id, {
        status: 'DISCONNECTED',
        disconnectedAt,
      });

      const { state: attackerState2 } = await stateStore.createState(attacker.id);
      const conflictRes2 = await request(app).get(
        `/api/v1/github/callback?code=atk_code_2&state=${encodeURIComponent(attackerState2)}&installation_id=${installationId.toString()}`,
      );
      expect(conflictRes2.status).toBe(409);
      expect((conflictRes2.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_OWNERSHIP_CONFLICT',
      );

      // Verify original owner's record was NEVER overwritten
      const preserved = await gitHubInstallationRepository.findByGitHubInstallationId(installationId);
      expect(preserved?.connectedByUserId).toBe(owner.id);
      expect(preserved?.connectedGithubUserId).toBe(ownerGhUserId);
      expect(preserved?.connectedGithubLogin).toBe('owner-gh');
      expect(preserved?.accountLogin).toBe('protected-org');
      expect(preserved?.permissions).toEqual({ contents: 'read' });
      expect(preserved?.status).toBe('DISCONNECTED');
      expect(preserved?.disconnectedAt?.toISOString()).toBe(disconnectedAt.toISOString());
    });
  });

  describe('Concurrency Safety & Unique Constraint Race Handling', () => {
    it('prevents duplicate records under concurrent callbacks for the same owner', async () => {
      const owner = await registerUser('persist-conc-same');
      const installationId = createUniqueBigIntId();
      const accountId = createUniqueBigIntId();
      const githubUserId = createUniqueBigIntId();
      createdInstallationIds.push(installationId);

      const { app, stateStore } = buildCallbackApp(() => ({
        installationId: installationId.toString(),
        appId: '556677',
        accountId: accountId.toString(),
        accountLogin: 'concurrent-org',
        accountType: 'Organization',
        repositorySelection: 'all',
        permissions: { contents: 'read' },
        githubUserId: githubUserId.toString(),
        githubUserLogin: 'concurrent-owner-gh',
      }));

      const [{ state: stateA }, { state: stateB }] = await Promise.all([
        stateStore.createState(owner.id),
        stateStore.createState(owner.id),
      ]);

      const [resA, resB] = await Promise.all([
        request(app).get(
          `/api/v1/github/callback?code=conc_a&state=${encodeURIComponent(stateA)}&installation_id=${installationId.toString()}`,
        ),
        request(app).get(
          `/api/v1/github/callback?code=conc_b&state=${encodeURIComponent(stateB)}&installation_id=${installationId.toString()}`,
        ),
      ]);

      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);

      const rows = await prisma.gitHubInstallation.findMany({
        where: { githubInstallationId: installationId },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.connectedByUserId).toBe(owner.id);
    });

    it('prevents concurrent first-time callbacks from different ShipIt users from duplicating or hijacking ownership', async () => {
      const user1 = await registerUser('persist-conc-u1');
      const user2 = await registerUser('persist-conc-u2');
      const installationId = createUniqueBigIntId();
      const accountId = createUniqueBigIntId();
      createdInstallationIds.push(installationId);

      const { app, stateStore } = buildCallbackApp(() => ({
        installationId: installationId.toString(),
        appId: '556677',
        accountId: accountId.toString(),
        accountLogin: 'race-org',
        accountType: 'Organization',
        githubUserId: '777111222',
        githubUserLogin: 'shared-org-admin',
      }));

      const [{ state: s1 }, { state: s2 }] = await Promise.all([
        stateStore.createState(user1.id),
        stateStore.createState(user2.id),
      ]);

      const [r1, r2] = await Promise.all([
        request(app).get(
          `/api/v1/github/callback?code=race_1&state=${encodeURIComponent(s1)}&installation_id=${installationId.toString()}`,
        ),
        request(app).get(
          `/api/v1/github/callback?code=race_2&state=${encodeURIComponent(s2)}&installation_id=${installationId.toString()}`,
        ),
      ]);

      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);

      const winnerUserId = r1.status === 200 ? user1.id : user2.id;
      const loserBody = (r1.status === 409 ? r1.body : r2.body) as ApiErrorResponse;
      expect(loserBody.error.code).toBe('GITHUB_INSTALLATION_OWNERSHIP_CONFLICT');

      const rows = await prisma.gitHubInstallation.findMany({
        where: { githubInstallationId: installationId },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.connectedByUserId).toBe(winnerUserId);
    });

    it('handles explicit PostgreSQL unique-constraint race deterministically without overwriting original owner', async () => {
      const owner = await registerUser('persist-p2002-owner');
      const contender = await registerUser('persist-p2002-contender');
      const installationId = createUniqueBigIntId();
      const accountId = createUniqueBigIntId();
      createdInstallationIds.push(installationId);

      // Persist owner record first
      await gitHubInstallationRepository.upsertVerifiedInstallation({
        githubInstallationId: installationId,
        appId: 556677n,
        accountId,
        accountLogin: 'p2002-org',
        accountType: 'ORGANIZATION',
        targetType: 'Organization',
        repositorySelection: 'selected',
        permissions: { contents: 'read' },
        connectedByUserId: owner.id,
        connectedGithubUserId: 1001n,
        connectedGithubLogin: 'p2002-owner',
        suspendedAt: null,
      });

      // Trigger simultaneous repository upserts (contender vs owner refresh)
      const [ownerResult, contenderResult] = await Promise.allSettled([
        gitHubInstallationRepository.upsertVerifiedInstallation({
          githubInstallationId: installationId,
          appId: 556677n,
          accountId,
          accountLogin: 'p2002-org-refreshed',
          accountType: 'ORGANIZATION',
          targetType: 'Organization',
          repositorySelection: 'all',
          permissions: { contents: 'write' },
          connectedByUserId: owner.id,
          connectedGithubUserId: 1001n,
          connectedGithubLogin: 'p2002-owner',
          suspendedAt: null,
        }),
        gitHubInstallationRepository.upsertVerifiedInstallation({
          githubInstallationId: installationId,
          appId: 556677n,
          accountId,
          accountLogin: 'hijacked-org',
          accountType: 'ORGANIZATION',
          targetType: 'Organization',
          repositorySelection: 'all',
          permissions: {},
          connectedByUserId: contender.id,
          connectedGithubUserId: 2002n,
          connectedGithubLogin: 'hijacker',
          suspendedAt: null,
        }),
      ]);

      expect(ownerResult.status).toBe('fulfilled');
      expect(contenderResult.status).toBe('rejected');
      if (contenderResult.status === 'rejected') {
        expect(contenderResult.reason).toBeInstanceOf(GitHubInstallationConflictError);
      }

      const finalRow = await gitHubInstallationRepository.findByGitHubInstallationId(installationId);
      expect(finalRow?.connectedByUserId).toBe(owner.id);
      expect(finalRow?.accountLogin).toBe('p2002-org-refreshed');
    });
  });

  describe('Failure Handling & Rollback', () => {
    it('does not persist any record if GitHub verification or BigInt validation fails', async () => {
      const user = await registerUser('persist-verify-fail');
      const installationId = createUniqueBigIntId();
      createdInstallationIds.push(installationId);

      // 1. Upstream GitHub API failure (401/502)
      const { app: failingApiApp, stateStore: stateStore1 } = buildCallbackApp(
        () => ({
          installationId: installationId.toString(),
          appId: '556677',
          accountId: '9001',
          accountLogin: 'fail-org',
          accountType: 'Organization',
          githubUserId: '888',
          githubUserLogin: 'fail-gh',
        }),
        { forceApiStatus: 401 },
      );

      const { state: s1 } = await stateStore1.createState(user.id);
      const apiErrRes = await request(failingApiApp).get(
        `/api/v1/github/callback?code=code_err&state=${encodeURIComponent(s1)}&installation_id=${installationId.toString()}`,
      );
      expect(apiErrRes.status).toBe(401);
      expect(await gitHubInstallationRepository.findByGitHubInstallationId(installationId)).toBeNull();

      // 2. App ID mismatch (installation belongs to another GitHub App)
      const { app: mismatchApp, stateStore: stateStore2 } = buildCallbackApp(() => ({
        installationId: installationId.toString(),
        appId: '999999', // Mismatch against configured 556677
        accountId: '9001',
        accountLogin: 'wrong-app-org',
        accountType: 'Organization',
        githubUserId: '888',
        githubUserLogin: 'wrong-app-gh',
      }));

      const { state: s2 } = await stateStore2.createState(user.id);
      const mismatchRes = await request(mismatchApp).get(
        `/api/v1/github/callback?code=code_mismatch&state=${encodeURIComponent(s2)}&installation_id=${installationId.toString()}`,
      );
      expect(mismatchRes.status).toBe(403);
      expect((mismatchRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_APP_MISMATCH',
      );
      expect(await gitHubInstallationRepository.findByGitHubInstallationId(installationId)).toBeNull();

      // 3. Invalid / out-of-range BigInt identifier rejected
      const { state: s3 } = await stateStore2.createState(user.id);
      const overflowRes = await request(mismatchApp).get(
        `/api/v1/github/callback?code=code_overflow&state=${encodeURIComponent(s3)}&installation_id=9223372036854775808`,
      );
      expect(overflowRes.status).toBe(400);
      expect((overflowRes.body as ApiErrorResponse).error.code).toBe('VALIDATION_ERROR');
    });

    it('fails callback cleanly without claiming success or leaking DB errors when persistence fails or rolls back', async () => {
      const user = await registerUser('persist-db-fail');
      const installationId = createUniqueBigIntId();
      const accountId = createUniqueBigIntId();
      createdInstallationIds.push(installationId);

      const failingRepo: GitHubInstallationRepository = {
        ...gitHubInstallationRepository,
        upsertVerifiedInstallation: vi
          .fn()
          .mockRejectedValue(
            new Error('ECONNREFUSED postgresql://shipit:supersecret@127.0.0.1:5434/shipit_dev'),
          ),
      };

      const { app, stateStore } = buildCallbackApp(
        () => ({
          installationId: installationId.toString(),
          appId: '556677',
          accountId: accountId.toString(),
          accountLogin: 'db-fail-org',
          accountType: 'Organization',
          githubUserId: '4455',
          githubUserLogin: 'db-fail-gh',
        }),
        { installationRepository: failingRepo },
      );

      const { state } = await stateStore.createState(user.id);
      const res = await request(app).get(
        `/api/v1/github/callback?code=code_dbfail&state=${encodeURIComponent(state)}&installation_id=${installationId.toString()}`,
      );

      expect(res.status).toBe(500);
      const errBody = res.body as ApiErrorResponse;
      expect(errBody.error.code).toBe('GITHUB_INSTALLATION_PERSISTENCE_FAILED');
      const serialized = JSON.stringify(errBody);
      expect(serialized).not.toContain('ECONNREFUSED');
      expect(serialized).not.toContain('supersecret');
      expect(serialized).not.toContain('postgresql://');
      expect(await gitHubInstallationRepository.findByGitHubInstallationId(installationId)).toBeNull();

      // Real PostgreSQL transaction rollback (non-existent ShipIt user FK violation) leaves no partial row
      const missingUserId = crypto.randomUUID();
      await expect(
        gitHubInstallationRepository.upsertVerifiedInstallation({
          githubInstallationId: installationId,
          appId: 556677n,
          accountId,
          accountLogin: 'rollback-org',
          accountType: 'ORGANIZATION',
          targetType: 'Organization',
          repositorySelection: 'selected',
          permissions: {},
          connectedByUserId: missingUserId,
          connectedGithubUserId: 1234n,
          connectedGithubLogin: 'rollback-gh',
          suspendedAt: null,
        }),
      ).rejects.toThrow();

      expect(await gitHubInstallationRepository.findByGitHubInstallationId(installationId)).toBeNull();
    });
  });
});

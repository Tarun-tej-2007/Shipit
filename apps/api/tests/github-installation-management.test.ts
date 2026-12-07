import crypto from 'node:crypto';
import {
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type AuthResponse,
  type GitHubInstallationDTO,
  githubInstallationDtoSchema,
} from '@shipit/shared';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import {
  createGitHubIntegration,
  FetchGitHubApiClient,
  GitHubOAuthService,
  InMemoryOAuthStateStore,
  parseGitHubEnv,
} from '../src/integrations/github/index.js';
import {
  gitHubInstallationRepository,
  type GitHubInstallationRepository,
} from '../src/repositories/githubInstallation.repository.js';
import { prisma } from '../src/repositories/prisma.js';

function createUniqueBigIntId(): bigint {
  const base = 9007199254740993n;
  const offset = BigInt(crypto.randomInt(10, 1_000_000_000));
  return base + offset;
}

describe('Phase 2.2.3.3 — GitHub Installation Management API', () => {
  const createdUserIds: string[] = [];
  const createdInstallationIds: bigint[] = [];
  const createdProjectIds: string[] = [];

  async function registerUser(prefix: string) {
    const app = createApp();
    const email = `${prefix}-${crypto.randomUUID()}@ghmgmt.shipit.local`;
    const res = await request(app).post('/api/v1/auth/register').send({
      name: `GH Mgmt ${prefix}`,
      email,
      password: 'MgmtTestPassword123',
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
    accountId?: bigint;
    accountLogin?: string;
    accountType?: 'USER' | 'ORGANIZATION';
    repositorySelection?: string;
    permissions?: Record<string, string>;
    connectedGithubUserId?: bigint;
    connectedGithubLogin?: string;
    suspendedAt?: Date | null;
    status?: 'ACTIVE' | 'SUSPENDED' | 'DISCONNECTED' | 'UNINSTALLED';
    disconnectedAt?: Date | null;
    uninstalledAt?: Date | null;
  }) {
    const githubInstallationId = params.githubInstallationId ?? createUniqueBigIntId();
    const accountId = params.accountId ?? createUniqueBigIntId();
    const connectedGithubUserId = params.connectedGithubUserId ?? createUniqueBigIntId();
    createdInstallationIds.push(githubInstallationId);

    const record = await gitHubInstallationRepository.upsertVerifiedInstallation({
      githubInstallationId,
      appId: params.appId ?? 556677n,
      accountId,
      accountLogin: params.accountLogin ?? `org-${githubInstallationId.toString()}`,
      accountType: params.accountType ?? 'ORGANIZATION',
      targetType: params.accountType === 'USER' ? 'User' : 'Organization',
      repositorySelection: params.repositorySelection ?? 'selected',
      permissions: params.permissions ?? { contents: 'read', metadata: 'read' },
      connectedByUserId: params.userId,
      connectedGithubUserId,
      connectedGithubLogin: params.connectedGithubLogin ?? 'octocat-owner',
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
      await prisma.gitHubInstallation.deleteMany({
        where: { connectedByUserId: { in: createdUserIds } },
      });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  describe('Security & Authentication Enforcement', () => {
    it('rejects unauthenticated requests across all management endpoints with 401', async () => {
      const app = createApp();
      const id = createUniqueBigIntId().toString();

      const listRes = await request(app).get('/api/v1/github/installations');
      expect(listRes.status).toBe(401);
      expect((listRes.body as ApiErrorResponse).error.code).toBe('MISSING_AUTH_HEADER');

      const getRes = await request(app).get(`/api/v1/github/installations/${id}`);
      expect(getRes.status).toBe(401);
      expect((getRes.body as ApiErrorResponse).error.code).toBe('MISSING_AUTH_HEADER');

      const deleteRes = await request(app).delete(`/api/v1/github/installations/${id}`);
      expect(deleteRes.status).toBe(401);
      expect((deleteRes.body as ApiErrorResponse).error.code).toBe('MISSING_AUTH_HEADER');
    });

    it('prevents client-supplied userId overrides and never exposes credentials or Prisma errors', async () => {
      const owner = await registerUser('mgmt-sec-owner');
      const caller = await registerUser('mgmt-sec-caller');
      const inst = await seedInstallation({
        userId: owner.id,
        accountLogin: 'secret-owner-org',
      });

      const app = createApp();

      // Caller attempts to spoof ?userId=<owner.id> or body userId on listing/get/delete
      const spoofList = await request(app)
        .get(`/api/v1/github/installations?userId=${owner.id}&connectedByUserId=${owner.id}`)
        .set('Authorization', `Bearer ${caller.accessToken}`);
      expect(spoofList.status).toBe(200);
      expect((spoofList.body as ApiSuccessResponse<GitHubInstallationDTO[]>).data).toEqual([]);

      const spoofGet = await request(app)
        .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}?userId=${owner.id}`)
        .set('Authorization', `Bearer ${caller.accessToken}`);
      expect(spoofGet.status).toBe(404);

      const spoofDelete = await request(app)
        .delete(`/api/v1/github/installations/${inst.githubInstallationId.toString()}?userId=${owner.id}`)
        .set('Authorization', `Bearer ${caller.accessToken}`)
        .send({ userId: owner.id, connectedByUserId: owner.id });
      expect(spoofDelete.status).toBe(404);

      // Verify response payloads never leak GitHub secrets or private keys even when configured
      const { privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      });
      const githubEnv = parseGitHubEnv({
        GITHUB_APP_ID: '556677',
        GITHUB_APP_CLIENT_ID: 'Iv1.sec556677',
        GITHUB_APP_CLIENT_SECRET: 'mgmt-client-secret-should-not-leak',
        GITHUB_APP_PRIVATE_KEY: privateKey,
        GITHUB_APP_NAME: 'shipit-mgmt-test-app',
        GITHUB_APP_WEBHOOK_SECRET: 'mgmt-webhook-secret-should-not-leak',
        GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
      });
      const integration = createGitHubIntegration(githubEnv, {
        stateStore: new InMemoryOAuthStateStore(false),
      });
      const configuredApp = createApp({
        gitHubInstallationService: integration.installationService,
      });

      const ownerListRes = await request(configuredApp)
        .get('/api/v1/github/installations')
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(ownerListRes.status).toBe(200);
      const serialized = JSON.stringify(ownerListRes.body);
      expect(serialized).not.toContain('mgmt-client-secret-should-not-leak');
      expect(serialized).not.toContain('mgmt-webhook-secret-should-not-leak');
      expect(serialized).not.toContain('BEGIN RSA PRIVATE KEY');
      expect(serialized).not.toContain(owner.accessToken);

      // Repository failure maps cleanly to 500 without leaking DB credentials or SQL text
      const failingRepo: GitHubInstallationRepository = {
        ...gitHubInstallationRepository,
        findByUserId: vi
          .fn()
          .mockRejectedValue(
            new Error('SELECT * FROM github_installations failed: postgres://shipit:secret@db:5434'),
          ),
      };
      const failingIntegration = createGitHubIntegration(githubEnv, {
        stateStore: new InMemoryOAuthStateStore(false),
        installationRepository: failingRepo,
      });
      const failingApp = createApp({
        gitHubInstallationService: failingIntegration.installationService,
      });

      const dbErrRes = await request(failingApp)
        .get('/api/v1/github/installations')
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(dbErrRes.status).toBe(500);
      expect((dbErrRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_PERSISTENCE_FAILED',
      );
      expect(JSON.stringify(dbErrRes.body)).not.toContain('postgres://');
      expect(JSON.stringify(dbErrRes.body)).not.toContain('SELECT *');
    });
  });

  describe('GET /api/v1/github/installations (List Owned Installations)', () => {
    it('returns empty list when user has no installations', async () => {
      const user = await registerUser('mgmt-list-empty');
      const app = createApp();

      const res = await request(app)
        .get('/api/v1/github/installations')
        .set('Authorization', `Bearer ${user.accessToken}`);

      expect(res.status).toBe(200);
      const body = res.body as ApiSuccessResponse<GitHubInstallationDTO[]>;
      expect(body.data).toEqual([]);
      expect(typeof body.requestId).toBe('string');
    });

    it('returns multiple installations owned by user with exact BigInt string IDs and excludes other users', async () => {
      const userA = await registerUser('mgmt-list-a');
      const userB = await registerUser('mgmt-list-b');

      const largeId1 = 9007199254740993n; // > Number.MAX_SAFE_INTEGER
      const maxBigIntId = 9223372036854775807n; // signed 64-bit max
      const instA1 = await seedInstallation({
        userId: userA.id,
        githubInstallationId: largeId1,
        appId: 9007199254740995n,
        accountId: 9007199254740997n,
        connectedGithubUserId: 9007199254740999n,
        accountLogin: 'org-alpha',
        permissions: { contents: 'read', metadata: 'read' },
      });
      const suspendedTime = new Date('2026-12-06T08:30:00.000Z');
      const instA2 = await seedInstallation({
        userId: userA.id,
        githubInstallationId: maxBigIntId,
        accountLogin: 'org-beta-suspended',
        suspendedAt: suspendedTime,
      });
      const instB = await seedInstallation({
        userId: userB.id,
        accountLogin: 'org-user-b-private',
      });

      const app = createApp();
      const resA = await request(app)
        .get('/api/v1/github/installations')
        .set('Authorization', `Bearer ${userA.accessToken}`);

      expect(resA.status).toBe(200);
      const bodyA = resA.body as ApiSuccessResponse<GitHubInstallationDTO[]>;
      expect(bodyA.data).toHaveLength(2);

      for (const item of bodyA.data) {
        expect(() => githubInstallationDtoSchema.parse(item)).not.toThrow();
        expect(item.connectedByUserId).toBe(userA.id);
      }

      const returnedIds = bodyA.data.map((item) => item.githubInstallationId);
      expect(returnedIds).toContain(largeId1.toString());
      expect(returnedIds).toContain(maxBigIntId.toString());
      expect(returnedIds).not.toContain(instB.githubInstallationId.toString());

      const dtoA1 = bodyA.data.find((d) => d.id === instA1.id)!;
      expect(dtoA1.githubInstallationId).toBe('9007199254740993');
      expect(dtoA1.appId).toBe('9007199254740995');
      expect(dtoA1.accountId).toBe('9007199254740997');
      expect(dtoA1.connectedGithubUserId).toBe('9007199254740999');
      expect(dtoA1.status).toBe('ACTIVE');

      const dtoA2 = bodyA.data.find((d) => d.id === instA2.id)!;
      expect(dtoA2.githubInstallationId).toBe('9223372036854775807');
      expect(dtoA2.status).toBe('SUSPENDED');
      expect(dtoA2.suspendedAt).toBe(suspendedTime.toISOString());
    });
  });

  describe('GET /api/v1/github/installations/:installationId (Get Single Installation)', () => {
    it('returns owned installation with exact 64-bit precision and does not alter disconnected state', async () => {
      const owner = await registerUser('mgmt-get-owner');
      const oddUnsafeId = createUniqueBigIntId();
      const disconnectedAt = new Date('2026-12-06T09:00:00.000Z');
      const inst = await seedInstallation({
        userId: owner.id,
        githubInstallationId: oddUnsafeId,
        status: 'DISCONNECTED',
        disconnectedAt,
      });

      const app = createApp();
      const res = await request(app)
        .get(`/api/v1/github/installations/${oddUnsafeId.toString()}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      expect(res.status).toBe(200);
      const body = res.body as ApiSuccessResponse<GitHubInstallationDTO>;
      expect(() => githubInstallationDtoSchema.parse(body.data)).not.toThrow();
      expect(body.data.id).toBe(inst.id);
      expect(body.data.githubInstallationId).toBe(oddUnsafeId.toString());
      expect(body.data.status).toBe('DISCONNECTED');
      expect(body.data.disconnectedAt).toBe(disconnectedAt.toISOString());
    });

    it('returns identical 404 for non-owner and missing installation, and 400 for invalid IDs', async () => {
      const owner = await registerUser('mgmt-get-iso-owner');
      const otherUser = await registerUser('mgmt-get-iso-other');
      const inst = await seedInstallation({ userId: owner.id });

      const app = createApp();

      const nonOwnerRes = await request(app)
        .get(`/api/v1/github/installations/${inst.githubInstallationId.toString()}`)
        .set('Authorization', `Bearer ${otherUser.accessToken}`);

      const missingId = createUniqueBigIntId();
      const missingRes = await request(app)
        .get(`/api/v1/github/installations/${missingId.toString()}`)
        .set('Authorization', `Bearer ${otherUser.accessToken}`);

      expect(nonOwnerRes.status).toBe(404);
      expect(missingRes.status).toBe(404);
      expect((nonOwnerRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_FOUND',
      );
      expect((missingRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_FOUND',
      );
      expect((nonOwnerRes.body as ApiErrorResponse).error.message).toBe(
        (missingRes.body as ApiErrorResponse).error.message,
      );

      for (const badId of ['not-a-number', '0', '-55', '9223372036854775808', inst.id]) {
        const badRes = await request(app)
          .get(`/api/v1/github/installations/${badId}`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(badRes.status).toBe(400);
        expect((badRes.body as ApiErrorResponse).error.code).toBe('VALIDATION_ERROR');
      }
    });
  });

  describe('DELETE /api/v1/github/installations/:installationId (Local Disconnect)', () => {
    it('locally disconnects active installation without deleting DB/project records or calling GitHub API, and is idempotent', async () => {
      const owner = await registerUser('mgmt-del-active');
      const instId = createUniqueBigIntId();
      const inst = await seedInstallation({
        userId: owner.id,
        githubInstallationId: instId,
      });

      // Seed an unrelated Project owned by the user to confirm it stays untouched
      const project = await prisma.project.create({
        data: {
          name: 'Mgmt Disconnect Project Check',
          slug: `mgmt-proj-${crypto.randomUUID().slice(0, 8)}`,
          ownerId: owner.id,
          members: { create: { userId: owner.id, role: 'OWNER' } },
        },
      });
      createdProjectIds.push(project.id);

      const outboundFetchSpy = vi.fn<typeof fetch>();
      const { privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      });
      const githubEnv = parseGitHubEnv({
        GITHUB_APP_ID: '556677',
        GITHUB_APP_CLIENT_ID: 'Iv1.del556677',
        GITHUB_APP_CLIENT_SECRET: 'del-secret-do-not-leak',
        GITHUB_APP_PRIVATE_KEY: privateKey,
        GITHUB_APP_NAME: 'shipit-del-test-app',
        GITHUB_APP_WEBHOOK_SECRET: 'del-webhook-secret-do-not-leak',
        GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
      });
      const integration = createGitHubIntegration(githubEnv, {
        stateStore: new InMemoryOAuthStateStore(false),
        oauthProvider: new GitHubOAuthService(githubEnv.config, { fetchFn: outboundFetchSpy }),
        apiClient: new FetchGitHubApiClient({ fetchFn: outboundFetchSpy }),
      });
      const app = createApp({ gitHubInstallationService: integration.installationService });

      const res1 = await request(app)
        .delete(`/api/v1/github/installations/${instId.toString()}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      expect(res1.status).toBe(200);
      const body1 = res1.body as ApiSuccessResponse<GitHubInstallationDTO>;
      expect(() => githubInstallationDtoSchema.parse(body1.data)).not.toThrow();
      expect(body1.data.id).toBe(inst.id);
      expect(body1.data.githubInstallationId).toBe(instId.toString());
      expect(body1.data.status).toBe('DISCONNECTED');
      expect(body1.data.disconnectedAt).not.toBeNull();
      expect(body1.data.suspendedAt).toBeNull();
      expect(body1.data.uninstalledAt).toBeNull();
      expect(outboundFetchSpy).not.toHaveBeenCalled();

      const originalDisconnectedAt = body1.data.disconnectedAt;

      // Wait briefly and send repeated + concurrent disconnect requests -> idempotent & preserves timestamp
      await new Promise((resolve) => setTimeout(resolve, 25));
      const [res2, res3] = await Promise.all([
        request(app)
          .delete(`/api/v1/github/installations/${instId.toString()}`)
          .set('Authorization', `Bearer ${owner.accessToken}`),
        request(app)
          .delete(`/api/v1/github/installations/${instId.toString()}`)
          .set('Authorization', `Bearer ${owner.accessToken}`),
      ]);

      expect(res2.status).toBe(200);
      expect(res3.status).toBe(200);
      expect((res2.body as ApiSuccessResponse<GitHubInstallationDTO>).data.status).toBe(
        'DISCONNECTED',
      );
      expect((res2.body as ApiSuccessResponse<GitHubInstallationDTO>).data.disconnectedAt).toBe(
        originalDisconnectedAt,
      );
      expect((res3.body as ApiSuccessResponse<GitHubInstallationDTO>).data.disconnectedAt).toBe(
        originalDisconnectedAt,
      );

      // DB installation row and Project record remain intact
      const dbRow = await gitHubInstallationRepository.findById(inst.id);
      expect(dbRow?.status).toBe('DISCONNECTED');
      expect(dbRow?.disconnectedAt?.toISOString()).toBe(originalDisconnectedAt);
      const dbProject = await prisma.project.findUnique({ where: { id: project.id } });
      expect(dbProject).not.toBeNull();
    });

    it('locally disconnects a SUSPENDED installation while preserving historical suspendedAt timestamp', async () => {
      const owner = await registerUser('mgmt-del-susp');
      const suspendedAt = new Date('2026-12-06T07:15:00.000Z');
      const inst = await seedInstallation({
        userId: owner.id,
        suspendedAt,
      });

      const app = createApp();
      const res = await request(app)
        .delete(`/api/v1/github/installations/${inst.githubInstallationId.toString()}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      expect(res.status).toBe(200);
      const body = res.body as ApiSuccessResponse<GitHubInstallationDTO>;
      expect(body.data.status).toBe('DISCONNECTED');
      expect(body.data.disconnectedAt).not.toBeNull();
      expect(body.data.suspendedAt).toBe(suspendedAt.toISOString());
      expect(body.data.uninstalledAt).toBeNull();

      // Repeated disconnect on previously suspended installation preserves both timestamps
      const resAgain = await request(app)
        .delete(`/api/v1/github/installations/${inst.githubInstallationId.toString()}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(resAgain.status).toBe(200);
      expect(
        (resAgain.body as ApiSuccessResponse<GitHubInstallationDTO>).data.disconnectedAt,
      ).toBe(body.data.disconnectedAt);
      expect(
        (resAgain.body as ApiSuccessResponse<GitHubInstallationDTO>).data.suspendedAt,
      ).toBe(suspendedAt.toISOString());
    });

    it('does not change an UNINSTALLED installation to DISCONNECTED and rejects non-owners with 404 leaving DB unchanged', async () => {
      const owner = await registerUser('mgmt-del-uninst-owner');
      const nonOwner = await registerUser('mgmt-del-non-owner');

      const uninstalledAt = new Date('2026-12-06T06:00:00.000Z');
      const uninst = await seedInstallation({
        userId: owner.id,
        status: 'UNINSTALLED',
        uninstalledAt,
      });

      const activeInst = await seedInstallation({
        userId: owner.id,
      });

      const app = createApp();

      // Non-owner cannot disconnect active or uninstalled installation (receives 404 without mutating DB)
      for (const target of [activeInst, uninst]) {
        const forbiddenAttempt = await request(app)
          .delete(`/api/v1/github/installations/${target.githubInstallationId.toString()}`)
          .set('Authorization', `Bearer ${nonOwner.accessToken}`);
        expect(forbiddenAttempt.status).toBe(404);
        expect((forbiddenAttempt.body as ApiErrorResponse).error.code).toBe(
          'GITHUB_INSTALLATION_NOT_FOUND',
        );
      }

      const untouchedActive = await gitHubInstallationRepository.findById(activeInst.id);
      expect(untouchedActive?.status).toBe('ACTIVE');
      expect(untouchedActive?.disconnectedAt).toBeNull();

      // Owner attempting local disconnect on an UNINSTALLED installation gets 409 conflict without status change
      const uninstAttempt = await request(app)
        .delete(`/api/v1/github/installations/${uninst.githubInstallationId.toString()}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      expect(uninstAttempt.status).toBe(409);
      expect((uninstAttempt.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_UNINSTALLED',
      );

      const persistedUninst = await gitHubInstallationRepository.findById(uninst.id);
      expect(persistedUninst?.status).toBe('UNINSTALLED');
      expect(persistedUninst?.uninstalledAt?.toISOString()).toBe(uninstalledAt.toISOString());
      expect(persistedUninst?.disconnectedAt).toBeNull();
    });
  });
});

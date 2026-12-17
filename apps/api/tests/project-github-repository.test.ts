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
  type ProjectRole,
} from '@shipit/shared';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import {
  createGitHubIntegration,
  FetchGitHubApiClient,
  InMemoryOAuthStateStore,
  parseGitHubEnv,
} from '../src/integrations/github/index.js';
import { gitHubInstallationRepository } from '../src/repositories/githubInstallation.repository.js';
import { prisma } from '../src/repositories/prisma.js';

const TEST_APP_ID = '889900';
const TEST_WEBHOOK_SECRET = 'repo-selection-webhook-secret-12345';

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

function buildRawRepoJsonItem(params: {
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
}): string {
  const ownerLogin = params.ownerLogin ?? 'shipit-org';
  const fullName = params.fullName ?? `${ownerLogin}/${params.name}`;
  const htmlUrl = params.htmlUrl ?? `https://github.com/${fullName}`;
  return `{"id":${params.id},"node_id":${JSON.stringify(`R_${params.name}`)},"name":${JSON.stringify(params.name)},"full_name":${JSON.stringify(fullName)},"owner":{"id":${params.ownerId ?? '9007199254740995'},"login":${JSON.stringify(ownerLogin)},"type":${JSON.stringify(params.ownerType ?? 'Organization')}},"description":${JSON.stringify(params.description ?? null)},"private":${JSON.stringify(params.isPrivate ?? false)},"default_branch":${JSON.stringify(params.defaultBranch ?? 'main')},"html_url":${JSON.stringify(htmlUrl)},"archived":${JSON.stringify(params.archived ?? false)},"disabled":${JSON.stringify(params.disabled ?? false)}}`;
}

describe('Phase 2.2.5.2 — Project GitHub Repository Persistence & Selection API', () => {
  const keyPair = generateTestKeyPair();
  const githubEnv = parseGitHubEnv({
    GITHUB_APP_ID: TEST_APP_ID,
    GITHUB_APP_CLIENT_ID: 'Iv1.projrepo889900',
    GITHUB_APP_CLIENT_SECRET: 'projrepo-client-secret-do-not-leak',
    GITHUB_APP_PRIVATE_KEY: keyPair.privateKey,
    GITHUB_APP_NAME: 'shipit-projrepo-test-app',
    GITHUB_APP_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
  });

  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdInstallationIds: bigint[] = [];
  const createdWebhookDeliveryIds: string[] = [];

  function buildApp(fetchFn: typeof fetch) {
    const integration = createGitHubIntegration(githubEnv, {
      stateStore: new InMemoryOAuthStateStore(false),
      apiClient: new FetchGitHubApiClient({ fetchFn }),
    });
    const app = createApp({
      gitHubInstallationService: integration.installationService,
      gitHubWebhookService: integration.webhookService,
      gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
    });
    return { app, integration };
  }

  const baseApp = createApp();

  async function registerUser(prefix: string) {
    const email = `${prefix}-${crypto.randomUUID()}@projrepo.shipit.local`;
    const res = await request(baseApp).post('/api/v1/auth/register').send({
      name: `ProjRepo ${prefix}`,
      email,
      password: 'RepoSelectionPassword123',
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
    const project = (res.body as ApiSuccessResponse<ProjectDetailDTO>).data;
    createdProjectIds.push(project.id);
    return project;
  }

  async function addProjectMember(
    ownerToken: string,
    projectId: string,
    email: string,
    role: Exclude<ProjectRole, 'OWNER'>,
  ) {
    const res = await request(baseApp)
      .post(`/api/v1/projects/${projectId}/members`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email, role });
    expect(res.status).toBe(201);
  }

  async function seedInstallation(params: {
    userId: string;
    githubInstallationId?: bigint;
    suspendedAt?: Date | null;
    status?: 'ACTIVE' | 'SUSPENDED' | 'DISCONNECTED' | 'UNINSTALLED';
    disconnectedAt?: Date | null;
    uninstalledAt?: Date | null;
  }) {
    const githubInstallationId = params.githubInstallationId ?? createUniqueBigIntId();
    createdInstallationIds.push(githubInstallationId);

    const record = await gitHubInstallationRepository.upsertVerifiedInstallation({
      githubInstallationId,
      appId: BigInt(TEST_APP_ID),
      accountId: createUniqueBigIntId(),
      accountLogin: `repo-org-${githubInstallationId.toString()}`,
      accountType: 'ORGANIZATION',
      targetType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      connectedByUserId: params.userId,
      connectedGithubUserId: createUniqueBigIntId(),
      connectedGithubLogin: 'repo-owner-gh',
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

  async function linkInstallation(
    appInstance: ReturnType<typeof createApp>,
    projectId: string,
    token: string,
    githubInstallationId: bigint,
  ) {
    const res = await request(appInstance)
      .put(`/api/v1/projects/${projectId}/github/installation`)
      .set('Authorization', `Bearer ${token}`)
      .send({ installationId: githubInstallationId.toString() });
    expect(res.status).toBe(200);
    return (res.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data;
  }

  function createDiscoveryFetchMock(
    rawRepos: string[],
    options?: {
      tokenSecret?: string;
      onRepoPageRequest?: (page: number, url: string) => Promise<void> | void;
    },
  ) {
    const tokenSecret = options?.tokenSecret ?? 'ghs_projRepoSelectionSecret987654';
    const capturedUrls: string[] = [];

    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      capturedUrls.push(url);

      if (url.includes('/access_tokens')) {
        return new Response(
          JSON.stringify({
            token: tokenSecret,
            expires_at: '2026-12-07T14:00:00Z',
            permissions: { contents: 'read', metadata: 'read' },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      const parsedUrl = new URL(url);
      const page = Number(parsedUrl.searchParams.get('page') ?? '1');
      if (options?.onRepoPageRequest) {
        await options.onRepoPageRequest(page, url);
      }

      const body = `{"total_count":${rawRepos.length},"repositories":[${rawRepos.join(',')}]}`;
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    return { fetchFn, capturedUrls, tokenSecret };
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

  describe('API, RBAC, and Route Compatibility', () => {
    it('enforces 401 unauthenticated, RBAC (OWNER/ADMIN manage, DEVELOPER/VIEWER read-only, non-member 404), and /api/projects compatibility', async () => {
      const owner = await registerUser('rbac-owner');
      const admin = await registerUser('rbac-admin');
      const developer = await registerUser('rbac-dev');
      const viewer = await registerUser('rbac-viewer');
      const outsider = await registerUser('rbac-outsider');

      const project = await createProject(owner.accessToken, 'Repo RBAC Project');
      await addProjectMember(owner.accessToken, project.id, admin.email, 'ADMIN');
      await addProjectMember(owner.accessToken, project.id, developer.email, 'DEVELOPER');
      await addProjectMember(owner.accessToken, project.id, viewer.email, 'VIEWER');

      const ownerInst = await seedInstallation({ userId: owner.id });
      const adminInst = await seedInstallation({ userId: admin.id });

      const repoOwnerId = '9007199254741201';
      const repoAdminId = '9007199254741202';
      const { fetchFn } = createDiscoveryFetchMock([
        buildRawRepoJsonItem({ id: repoOwnerId, name: 'owner-repo' }),
        buildRawRepoJsonItem({ id: repoAdminId, name: 'admin-repo' }),
      ]);
      const { app } = buildApp(fetchFn);

      // 1. Unauthenticated requests -> 401 on both mounts
      for (const prefix of ['/api/v1/projects', '/api/projects']) {
        expect((await request(app).get(`${prefix}/${project.id}/github/repository`)).status).toBe(401);
        expect(
          (
            await request(app)
              .put(`${prefix}/${project.id}/github/repository`)
              .send({ repositoryId: repoOwnerId })
          ).status,
        ).toBe(401);
        expect((await request(app).delete(`${prefix}/${project.id}/github/repository`)).status).toBe(
          401,
        );
      }

      await linkInstallation(app, project.id, owner.accessToken, ownerInst.githubInstallationId);

      // 2. Non-member -> hidden 404 PROJECT_NOT_FOUND across GET/PUT/DELETE
      for (const prefix of ['/api/v1/projects', '/api/projects']) {
        const gRes = await request(app)
          .get(`${prefix}/${project.id}/github/repository`)
          .set('Authorization', `Bearer ${outsider.accessToken}`);
        expect(gRes.status).toBe(404);
        expect((gRes.body as ApiErrorResponse).error.code).toBe('PROJECT_NOT_FOUND');

        const pRes = await request(app)
          .put(`${prefix}/${project.id}/github/repository`)
          .set('Authorization', `Bearer ${outsider.accessToken}`)
          .send({ repositoryId: repoOwnerId });
        expect(pRes.status).toBe(404);
        expect((pRes.body as ApiErrorResponse).error.code).toBe('PROJECT_NOT_FOUND');

        const dRes = await request(app)
          .delete(`${prefix}/${project.id}/github/repository`)
          .set('Authorization', `Bearer ${outsider.accessToken}`);
        expect(dRes.status).toBe(404);
        expect((dRes.body as ApiErrorResponse).error.code).toBe('PROJECT_NOT_FOUND');
      }

      // 3. DEVELOPER & VIEWER: GET allowed (200), PUT & DELETE forbidden (403)
      for (const memberToken of [developer.accessToken, viewer.accessToken]) {
        const readRes = await request(app)
          .get(`/api/v1/projects/${project.id}/github/repository`)
          .set('Authorization', `Bearer ${memberToken}`);
        expect(readRes.status).toBe(200);
        expect((readRes.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data).toEqual({
          projectId: project.id,
          selected: false,
          repository: null,
          selectedByUserId: null,
          selectedAt: null,
          sync: null,
        });

        const putForbidden = await request(app)
          .put(`/api/v1/projects/${project.id}/github/repository`)
          .set('Authorization', `Bearer ${memberToken}`)
          .send({ repositoryId: repoOwnerId });
        expect(putForbidden.status).toBe(403);
        expect((putForbidden.body as ApiErrorResponse).error.code).toBe('FORBIDDEN_PROJECT_ACTION');

        const delForbidden = await request(app)
          .delete(`/api/v1/projects/${project.id}/github/repository`)
          .set('Authorization', `Bearer ${memberToken}`);
        expect(delForbidden.status).toBe(403);
        expect((delForbidden.body as ApiErrorResponse).error.code).toBe('FORBIDDEN_PROJECT_ACTION');
      }

      // 4. OWNER can PUT (via /api/projects compatibility alias), GET (via /api/v1/projects), and DELETE
      const ownerPutAlias = await request(app)
        .put(`/api/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repoOwnerId });
      expect(ownerPutAlias.status).toBe(200);
      expect(
        (ownerPutAlias.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data
          .repository?.id,
      ).toBe(repoOwnerId);

      const ownerGetV1 = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(ownerGetV1.status).toBe(200);
      expect(
        (ownerGetV1.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data.repository
          ?.id,
      ).toBe(repoOwnerId);

      // ADMIN can GET and DELETE, and can PUT when installation belongs to ADMIN
      const adminGet = await request(app)
        .get(`/api/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(adminGet.status).toBe(200);

      // ADMIN cannot select against an installation owned by OWNER -> 404 GITHUB_INSTALLATION_NOT_FOUND
      const adminForeignInstPut = await request(app)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ repositoryId: repoOwnerId });
      expect(adminForeignInstPut.status).toBe(404);
      expect((adminForeignInstPut.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_FOUND',
      );

      // ADMIN deletes existing selection and links ADMIN-owned installation to select via ADMIN
      const adminDel = await request(app)
        .delete(`/api/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(adminDel.status).toBe(200);
      expect(
        (adminDel.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data.selected,
      ).toBe(false);

      const unlinkOwnerRes = await request(app)
        .delete(`/api/v1/projects/${project.id}/github/installation`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(unlinkOwnerRes.status).toBe(200);

      await linkInstallation(app, project.id, admin.accessToken, adminInst.githubInstallationId);
      const adminOwnPut = await request(app)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ repositoryId: repoAdminId });
      expect(adminOwnPut.status).toBe(200);
      const adminData = (adminOwnPut.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>)
        .data;
      expect(adminData.selectedByUserId).toBe(admin.id);
      expect(adminData.repository?.id).toBe(repoAdminId);

      const ownerDelFinal = await request(app)
        .delete(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(ownerDelFinal.status).toBe(200);
    });
  });

  describe('Installation Validation & Repository Verification', () => {
    it('rejects unlinked, suspended, disconnected, uninstalled, and non-owned installations with zero GitHub API calls', async () => {
      const owner = await registerUser('inst-val-owner');
      const stranger = await registerUser('inst-val-stranger');
      const project = await createProject(owner.accessToken, 'Installation Precondition Project');

      const fetchSpy = vi.fn<typeof fetch>();
      const { app } = buildApp(fetchSpy);
      const repoId = '9007199254741301';

      // 1. Project without linked installation -> 409 PROJECT_GITHUB_INSTALLATION_NOT_LINKED
      const noLinkRes = await request(app)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repoId });
      expect(noLinkRes.status).toBe(409);
      expect((noLinkRes.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_INSTALLATION_NOT_LINKED',
      );

      // Link active installation first, then mutate to SUSPENDED / DISCONNECTED / UNINSTALLED
      const activeInst = await seedInstallation({ userId: owner.id });
      await linkInstallation(app, project.id, owner.accessToken, activeInst.githubInstallationId);

      // Suspended
      await gitHubInstallationRepository.updateLifecycle(activeInst.id, {
        status: 'SUSPENDED',
        suspendedAt: new Date('2026-12-07T08:00:00.000Z'),
      });
      const suspRes = await request(app)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repoId });
      expect(suspRes.status).toBe(409);
      expect((suspRes.body as ApiErrorResponse).error.code).toBe('GITHUB_INSTALLATION_NOT_ACTIVE');

      // Disconnected
      await gitHubInstallationRepository.updateLifecycle(activeInst.id, {
        status: 'DISCONNECTED',
        disconnectedAt: new Date('2026-12-07T09:00:00.000Z'),
      });
      const discRes = await request(app)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repoId });
      expect(discRes.status).toBe(409);
      expect((discRes.body as ApiErrorResponse).error.code).toBe('GITHUB_INSTALLATION_NOT_ACTIVE');

      // Uninstalled
      await gitHubInstallationRepository.updateLifecycle(activeInst.id, {
        status: 'UNINSTALLED',
        uninstalledAt: new Date('2026-12-07T09:30:00.000Z'),
      });
      const uninstRes = await request(app)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repoId });
      expect(uninstRes.status).toBe(409);
      expect((uninstRes.body as ApiErrorResponse).error.code).toBe('GITHUB_INSTALLATION_NOT_ACTIVE');

      // Restore ACTIVE, then verify project ADMIN who does not own the installation is rejected
      await gitHubInstallationRepository.updateLifecycle(activeInst.id, {
        status: 'ACTIVE',
        suspendedAt: null,
        disconnectedAt: null,
        uninstalledAt: null,
      });
      await addProjectMember(owner.accessToken, project.id, stranger.email, 'ADMIN');
      const nonOwnerRes = await request(app)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${stranger.accessToken}`)
        .send({ repositoryId: repoId });
      expect(nonOwnerRes.status).toBe(404);
      expect((nonOwnerRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_FOUND',
      );

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('verifies repository membership strictly via /installation/repositories, preserves >53-bit BigInt IDs, rejects inaccessible/ungranted/invalid IDs, and ignores spoofed client metadata', async () => {
      const owner = await registerUser('repo-verify-owner');
      const project = await createProject(owner.accessToken, 'Verified Repo Project');
      const inst = await seedInstallation({ userId: owner.id });

      const accessibleLargeId = '9223372036854775807'; // max signed 64-bit integer
      const inaccessiblePrivateId = '9007199254741399';
      const ungrantedPublicId = '9007199254741400';

      const { fetchFn, capturedUrls, tokenSecret } = createDiscoveryFetchMock([
        buildRawRepoJsonItem({
          id: accessibleLargeId,
          name: 'authoritative-service',
          fullName: 'real-org/authoritative-service',
          ownerId: '9007199254749999',
          ownerLogin: 'real-org',
          ownerType: 'Organization',
          description: 'Authoritative description from GitHub',
          isPrivate: true,
          defaultBranch: 'production',
          htmlUrl: 'https://github.com/real-org/authoritative-service',
          archived: false,
          disabled: false,
        }),
      ]);
      const { app } = buildApp(fetchFn);
      await linkInstallation(app, project.id, owner.accessToken, inst.githubInstallationId);

      // 1. Invalid / overflowing repository IDs -> 400 VALIDATION_ERROR
      for (const badRepoId of ['abc', '0', '-5', '9223372036854775808']) {
        const badRes = await request(app)
          .put(`/api/v1/projects/${project.id}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ repositoryId: badRepoId });
        expect(badRes.status).toBe(400);
        expect((badRes.body as ApiErrorResponse).error.code).toBe('VALIDATION_ERROR');
      }

      // 2. Spoofed client-supplied metadata must never override verified GitHub metadata
      const selectRes = await request(app)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          repositoryId: accessibleLargeId,
          name: 'spoofed-name',
          fullName: 'evil-attacker/spoofed-name',
          ownerLogin: 'evil-attacker',
          ownerType: 'USER',
          description: 'Spoofed description',
          isPrivate: false,
          defaultBranch: 'hijack-branch',
          htmlUrl: 'https://evil.example.com/spoofed',
          archived: true,
          disabled: true,
          syncStatus: 'DELETED',
        });

      expect(selectRes.status).toBe(200);
      const body = (selectRes.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data;
      expect(() => projectGitHubRepositoryConnectionDtoSchema.parse(body)).not.toThrow();
      expect(body).toMatchObject({
        projectId: project.id,
        selected: true,
        selectedByUserId: owner.id,
        repository: {
          id: accessibleLargeId,
          name: 'authoritative-service',
          fullName: 'real-org/authoritative-service',
          ownerLogin: 'real-org',
          ownerType: 'ORGANIZATION',
          description: 'Authoritative description from GitHub',
          isPrivate: true,
          defaultBranch: 'production',
          htmlUrl: 'https://github.com/real-org/authoritative-service',
          archived: false,
          disabled: false,
          syncStatus: 'ACTIVE',
        },
      });
      expect(new Date(body.selectedAt!).toISOString()).toBe(body.selectedAt);
      expect(JSON.stringify(selectRes.body)).not.toContain(tokenSecret);

      // Must verify membership strictly via /installation/repositories (never /repositories/{id})
      expect(capturedUrls.some((url) => url.includes('/installation/repositories'))).toBe(true);
      expect(capturedUrls.some((url) => /\/repositories\/\d+/.test(url))).toBe(false);

      // Persisted DB row holds exact BigInt & zero spoofed values
      const dbRow = await prisma.projectGitHubRepository.findUnique({
        where: { projectId: project.id },
      });
      expect(dbRow).not.toBeNull();
      expect(dbRow!.githubRepositoryId).toBe(9223372036854775807n);
      expect(dbRow!.githubInstallationId).toBe(inst.githubInstallationId);
      expect(dbRow!.fullName).toBe('real-org/authoritative-service');

      // 3. Inaccessible private & ungranted public repositories are rejected cleanly -> 404 GITHUB_REPOSITORY_NOT_ACCESSIBLE
      for (const ungrantedId of [inaccessiblePrivateId, ungrantedPublicId]) {
        const deniedRes = await request(app)
          .put(`/api/v1/projects/${project.id}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ repositoryId: ungrantedId });
        expect(deniedRes.status).toBe(404);
        expect((deniedRes.body as ApiErrorResponse).error.code).toBe(
          'GITHUB_REPOSITORY_NOT_ACCESSIBLE',
        );
      }

      // Existing selection remained intact after rejected requests
      const stillRow = await prisma.projectGitHubRepository.findUnique({
        where: { projectId: project.id },
      });
      expect(stillRow!.githubRepositoryId).toBe(9223372036854775807n);
    });
  });

  describe('Persistence, Replacement, Idempotency & Lifecycle SyncStatus', () => {
    it('supports initial selection, idempotent re-selection, replacement, GET, and idempotent DELETE without touching installation', async () => {
      const owner = await registerUser('persist-owner');
      const admin = await registerUser('persist-admin');
      const project = await createProject(owner.accessToken, 'Persistence Project');
      await addProjectMember(owner.accessToken, project.id, admin.email, 'ADMIN');

      const ownerInst = await seedInstallation({ userId: owner.id });

      const repo1Id = '9007199254741501';
      const repo2Id = '9007199254741502';
      const repo3DisabledId = '9007199254741503';
      const { fetchFn } = createDiscoveryFetchMock([
        buildRawRepoJsonItem({
          id: repo1Id,
          name: 'repo-one',
          ownerLogin: 'user-owner',
          ownerType: 'User',
          isPrivate: false,
          archived: false,
        }),
        buildRawRepoJsonItem({
          id: repo2Id,
          name: 'repo-two',
          ownerLogin: 'org-owner',
          ownerType: 'Organization',
          isPrivate: true,
          archived: true,
        }),
        buildRawRepoJsonItem({
          id: repo3DisabledId,
          name: 'repo-three',
          archived: true,
          disabled: true,
        }),
      ]);
      const { app } = buildApp(fetchFn);

      // Empty GET initially
      const initialGet = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(initialGet.status).toBe(200);
      expect(
        (initialGet.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data,
      ).toEqual({
        projectId: project.id,
        selected: false,
        repository: null,
        selectedByUserId: null,
        selectedAt: null,
        sync: null,
      });

      await linkInstallation(app, project.id, owner.accessToken, ownerInst.githubInstallationId);

      // 1. Initial selection
      const firstPut = await request(app)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repo1Id });
      expect(firstPut.status).toBe(200);
      const firstData = (firstPut.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>)
        .data;
      expect(firstData.repository?.id).toBe(repo1Id);
      expect(firstData.repository?.ownerType).toBe('USER');
      expect(firstData.repository?.syncStatus).toBe('ACTIVE');

      // 2. Idempotent repeat selection
      const repeatPut = await request(app)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repo1Id });
      expect(repeatPut.status).toBe(200);
      expect(
        (repeatPut.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data.repository
          ?.id,
      ).toBe(repo1Id);

      // 3. Replace with archived repo -> updates selection and derives ARCHIVED syncStatus
      const replacePut = await request(app)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repo2Id });
      expect(replacePut.status).toBe(200);
      const replacedData = (
        replacePut.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>
      ).data;
      expect(replacedData.repository?.id).toBe(repo2Id);
      expect(replacedData.repository?.archived).toBe(true);
      expect(replacedData.repository?.syncStatus).toBe('ARCHIVED');
      expect(await prisma.projectGitHubRepository.count({ where: { projectId: project.id } })).toBe(
        1,
      );

      // 4. Replace with disabled repo -> derives DISABLED syncStatus
      const disabledPut = await request(app)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repo3DisabledId });
      expect(disabledPut.status).toBe(200);
      expect(
        (disabledPut.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data
          .repository?.syncStatus,
      ).toBe('DISABLED');

      // 5. GET after selection returns persisted repo
      const getAfter = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(getAfter.status).toBe(200);
      expect(
        (getAfter.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data.repository
          ?.id,
      ).toBe(repo3DisabledId);

      // 6. Idempotent DELETE calls 0 upstream GitHub APIs and preserves project link + installation
      const fetchCallsBeforeDelete = fetchFn.mock.calls.length;
      const firstDel = await request(app)
        .delete(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(firstDel.status).toBe(200);
      expect(
        (firstDel.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data,
      ).toEqual({
        projectId: project.id,
        selected: false,
        repository: null,
        selectedByUserId: null,
        selectedAt: null,
        sync: null,
      });

      const secondDel = await request(app)
        .delete(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(secondDel.status).toBe(200);
      expect(fetchFn).toHaveBeenCalledTimes(fetchCallsBeforeDelete);

      const getAfterDel = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(getAfterDel.status).toBe(200);
      expect(
        (getAfterDel.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data
          .selected,
      ).toBe(false);

      // Installation link & underlying installation record preserved intact
      const linkStillExists = await prisma.projectGitHubInstallation.findUnique({
        where: { projectId: project.id },
      });
      const instStillActive = await prisma.gitHubInstallation.findUnique({
        where: { id: ownerInst.id },
      });
      expect(linkStillExists).not.toBeNull();
      expect(instStillActive?.status).toBe('ACTIVE');
    });
  });

  describe('Concurrency, In-Flight Races & Lifecycle Cleanup', () => {
    it('handles concurrent PUT selections cleanly without constraint errors or orphaned state', async () => {
      const owner = await registerUser('conc-sel-owner');
      const project = await createProject(owner.accessToken, 'Concurrent Selection Project');
      const inst = await seedInstallation({ userId: owner.id });

      const repoA = '9007199254741601';
      const repoB = '9007199254741602';
      const { fetchFn } = createDiscoveryFetchMock([
        buildRawRepoJsonItem({ id: repoA, name: 'concurrent-a' }),
        buildRawRepoJsonItem({ id: repoB, name: 'concurrent-b' }),
      ]);
      const { app } = buildApp(fetchFn);
      await linkInstallation(app, project.id, owner.accessToken, inst.githubInstallationId);

      const [resA, resB] = await Promise.all([
        request(app)
          .put(`/api/v1/projects/${project.id}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ repositoryId: repoA }),
        request(app)
          .put(`/api/v1/projects/${project.id}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ repositoryId: repoB }),
      ]);

      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);

      const rows = await prisma.projectGitHubRepository.findMany({
        where: { projectId: project.id },
      });
      expect(rows).toHaveLength(1);
      expect([BigInt(repoA), BigInt(repoB)]).toContain(rows[0]!.githubRepositoryId);
    });

    it('rejects stale in-flight selection when installation link changes, is unlinked, disconnected, suspended, or deleted via webhook', async () => {
      const owner = await registerUser('race-owner');
      const repoId = '9007199254741701';

      // Helper to pause during discovery HTTP /installation/repositories while racing action commits
      async function runInFlightRace(
        onInFlightDiscovery: (params: {
          app: ReturnType<typeof createApp>;
          projectId: string;
          instId: bigint;
          instDbId: string;
        }) => Promise<void>,
      ) {
        const project = await createProject(owner.accessToken, `Race-${crypto.randomUUID()}`);
        const inst = await seedInstallation({ userId: owner.id });
        let injected = false;
        const appHolder: { current?: ReturnType<typeof createApp> } = {};

        const { fetchFn } = createDiscoveryFetchMock(
          [buildRawRepoJsonItem({ id: repoId, name: 'race-repo' })],
          {
            onRepoPageRequest: async () => {
              if (!injected && appHolder.current) {
                injected = true;
                await onInFlightDiscovery({
                  app: appHolder.current,
                  projectId: project.id,
                  instId: inst.githubInstallationId,
                  instDbId: inst.id,
                });
              }
            },
          },
        );
        const { app } = buildApp(fetchFn);
        appHolder.current = app;
        await linkInstallation(app, project.id, owner.accessToken, inst.githubInstallationId);

        const selectRes = await request(app)
          .put(`/api/v1/projects/${project.id}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ repositoryId: repoId });

        const persisted = await prisma.projectGitHubRepository.findUnique({
          where: { projectId: project.id },
        });
        expect(persisted).toBeNull();
        return { selectRes, projectId: project.id, instId: inst.githubInstallationId, instDbId: inst.id };
      }

      // 1. Project installation replaced in-flight -> 409 PROJECT_GITHUB_INSTALLATION_CHANGED
      const secondInst = await seedInstallation({ userId: owner.id });
      const relinkRace = await runInFlightRace(async ({ projectId }) => {
        await prisma.projectGitHubInstallation.update({
          where: { projectId },
          data: { githubInstallationId: secondInst.id },
        });
      });
      expect(relinkRace.selectRes.status).toBe(409);
      expect((relinkRace.selectRes.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_INSTALLATION_CHANGED',
      );

      // 2. Concurrent unlink during in-flight discovery -> 409 PROJECT_GITHUB_INSTALLATION_NOT_LINKED
      const unlinkRace = await runInFlightRace(async ({ app, projectId }) => {
        const unlinkRes = await request(app)
          .delete(`/api/v1/projects/${projectId}/github/installation`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(unlinkRes.status).toBe(200);
      });
      expect(unlinkRace.selectRes.status).toBe(409);
      expect((unlinkRace.selectRes.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_INSTALLATION_NOT_LINKED',
      );

      // 3. Concurrent local disconnect during in-flight discovery -> 409 GITHUB_INSTALLATION_NOT_ACTIVE
      const disconnectRace = await runInFlightRace(async ({ app, instId }) => {
        const discRes = await request(app)
          .delete(`/api/v1/github/installations/${instId.toString()}`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(discRes.status).toBe(200);
      });
      expect(disconnectRace.selectRes.status).toBe(409);
      expect((disconnectRace.selectRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_ACTIVE',
      );

      // 4. Concurrent installation.suspend webhook during in-flight discovery -> 409 GITHUB_INSTALLATION_NOT_ACTIVE
      const suspendRace = await runInFlightRace(async ({ app, instId }) => {
        const deliveryId = `del-susp-${crypto.randomUUID()}`;
        createdWebhookDeliveryIds.push(deliveryId);
        const payload = `{"action":"suspend","installation":{"id":${instId.toString()},"app_id":${TEST_APP_ID},"account":{"id":9007199254741999,"login":"race-org","type":"Organization"},"suspended_at":"2026-12-07T11:00:00Z"}}`;
        const whRes = await request(app)
          .post('/api/v1/github/webhooks')
          .set('Content-Type', 'application/json')
          .set('X-GitHub-Event', 'installation')
          .set('X-GitHub-Delivery', deliveryId)
          .set('X-Hub-Signature-256', signWebhookPayload(payload))
          .send(payload);
        expect(whRes.status).toBe(200);
      });
      expect(suspendRace.selectRes.status).toBe(409);
      expect((suspendRace.selectRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_ACTIVE',
      );

      // 5. Concurrent installation.deleted webhook during in-flight discovery -> 409 (unlinked or inactive)
      const deleteRace = await runInFlightRace(async ({ app, instId }) => {
        const deliveryId = `del-uninst-${crypto.randomUUID()}`;
        createdWebhookDeliveryIds.push(deliveryId);
        const payload = `{"action":"deleted","installation":{"id":${instId.toString()},"app_id":${TEST_APP_ID},"account":{"id":9007199254741999,"login":"race-org","type":"Organization"},"suspended_at":null}}`;
        const whRes = await request(app)
          .post('/api/v1/github/webhooks')
          .set('Content-Type', 'application/json')
          .set('X-GitHub-Event', 'installation')
          .set('X-GitHub-Delivery', deliveryId)
          .set('X-Hub-Signature-256', signWebhookPayload(payload))
          .send(payload);
        expect(whRes.status).toBe(200);
      });
      expect(deleteRace.selectRes.status).toBe(409);
      expect(['PROJECT_GITHUB_INSTALLATION_NOT_LINKED', 'GITHUB_INSTALLATION_NOT_ACTIVE']).toContain(
        (deleteRace.selectRes.body as ApiErrorResponse).error.code,
      );
      const deletedInst = await prisma.gitHubInstallation.findUnique({
        where: { id: deleteRace.instDbId },
      });
      expect(deletedInst?.status).toBe('UNINSTALLED');
    });

    it('removes repository selection transactionally on unlink and installation.deleted webhook, and preserves selection across disconnect/suspend or rolled-back webhook', async () => {
      const owner = await registerUser('cleanup-owner');
      const repoId = '9007199254741801';
      const { fetchFn } = createDiscoveryFetchMock([
        buildRawRepoJsonItem({ id: repoId, name: 'cleanup-repo' }),
      ]);
      const { app } = buildApp(fetchFn);

      // A. Unlink removes repository selection while preserving underlying GitHubInstallation
      const projectA = await createProject(owner.accessToken, 'Cleanup Unlink Project');
      const instA = await seedInstallation({ userId: owner.id });
      await linkInstallation(app, projectA.id, owner.accessToken, instA.githubInstallationId);

      const selARes = await request(app)
        .put(`/api/v1/projects/${projectA.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repoId });
      expect(selARes.status).toBe(200);
      expect(
        await prisma.projectGitHubRepository.findUnique({ where: { projectId: projectA.id } }),
      ).not.toBeNull();

      const unlinkARes = await request(app)
        .delete(`/api/v1/projects/${projectA.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(unlinkARes.status).toBe(200);

      expect(
        await prisma.projectGitHubRepository.findUnique({ where: { projectId: projectA.id } }),
      ).toBeNull();
      expect(
        await prisma.projectGitHubInstallation.findUnique({ where: { projectId: projectA.id } }),
      ).toBeNull();
      const instARow = await prisma.gitHubInstallation.findUnique({ where: { id: instA.id } });
      expect(instARow?.status).toBe('ACTIVE');

      const getAfterUnlink = await request(app)
        .get(`/api/v1/projects/${projectA.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(getAfterUnlink.status).toBe(200);
      expect(
        (getAfterUnlink.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data
          .selected,
      ).toBe(false);

      // B. Disconnect & suspend preserve existing selection row; installation.deleted webhook cleans it up
      const projectB = await createProject(owner.accessToken, 'Cleanup Webhook Project');
      const instB = await seedInstallation({ userId: owner.id });
      await linkInstallation(app, projectB.id, owner.accessToken, instB.githubInstallationId);

      const selBRes = await request(app)
        .put(`/api/v1/projects/${projectB.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repoId });
      expect(selBRes.status).toBe(200);

      // Webhook suspend does not silently drop link or repository selection
      const suspDelivery = `del-clean-susp-${crypto.randomUUID()}`;
      createdWebhookDeliveryIds.push(suspDelivery);
      const suspPayload = `{"action":"suspend","installation":{"id":${instB.githubInstallationId.toString()},"app_id":${TEST_APP_ID},"account":{"id":9007199254741999,"login":"clean-org","type":"Organization"},"suspended_at":"2026-12-07T11:05:00Z"}}`;
      const suspWhRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', suspDelivery)
        .set('X-Hub-Signature-256', signWebhookPayload(suspPayload))
        .send(suspPayload);
      expect(suspWhRes.status).toBe(200);
      const repoAfterSuspend = await prisma.projectGitHubRepository.findUnique({
        where: { projectId: projectB.id },
      });
      expect(repoAfterSuspend?.syncStatus).toBe('INSTALLATION_INACTIVE');

      const getWhileSuspended = await request(app)
        .get(`/api/v1/projects/${projectB.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(getWhileSuspended.status).toBe(200);
      expect(
        (getWhileSuspended.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data
          .repository?.syncStatus,
      ).toBe('INSTALLATION_INACTIVE');

      // Local disconnect also preserves link & existing selection row with INSTALLATION_INACTIVE while blocking new selections
      const discBRes = await request(app)
        .delete(`/api/v1/github/installations/${instB.githubInstallationId.toString()}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(discBRes.status).toBe(200);
      const repoAfterDisconnect = await prisma.projectGitHubRepository.findUnique({
        where: { projectId: projectB.id },
      });
      expect(repoAfterDisconnect?.syncStatus).toBe('INSTALLATION_INACTIVE');

      // C. Rollback safety: if webhook transaction fails after deleting selection/link, everything rolls back
      const existingDelivery = `del-rollback-${crypto.randomUUID()}`;
      createdWebhookDeliveryIds.push(existingDelivery);
      await prisma.gitHubWebhookDelivery.create({
        data: {
          deliveryId: existingDelivery,
          event: 'installation',
          action: 'deleted',
          githubInstallationId: instB.githubInstallationId,
          outcome: 'PROCESSED',
        },
      });
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.projectGitHubRepository.deleteMany({ where: { projectId: projectB.id } });
          await tx.projectGitHubInstallation.deleteMany({ where: { githubInstallationId: instB.id } });
          await tx.gitHubInstallation.update({
            where: { id: instB.id },
            data: { status: 'UNINSTALLED', uninstalledAt: new Date() },
          });
          await tx.gitHubWebhookDelivery.create({
            data: {
              deliveryId: existingDelivery,
              event: 'installation',
              action: 'deleted',
              githubInstallationId: instB.githubInstallationId,
              outcome: 'PROCESSED',
            },
          });
        }),
      ).rejects.toThrow();

      expect(
        await prisma.projectGitHubRepository.findUnique({ where: { projectId: projectB.id } }),
      ).not.toBeNull();

      // D. Real installation.deleted webhook deletes selection and link atomically
      const delDelivery = `del-clean-uninst-${crypto.randomUUID()}`;
      createdWebhookDeliveryIds.push(delDelivery);
      const delPayload = `{"action":"deleted","installation":{"id":${instB.githubInstallationId.toString()},"app_id":${TEST_APP_ID},"account":{"id":9007199254741999,"login":"clean-org","type":"Organization"},"suspended_at":null}}`;
      const delWhRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', delDelivery)
        .set('X-Hub-Signature-256', signWebhookPayload(delPayload))
        .send(delPayload);
      expect(delWhRes.status).toBe(200);
      expect((delWhRes.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status).toBe(
        'processed',
      );

      expect(
        await prisma.projectGitHubRepository.findUnique({ where: { projectId: projectB.id } }),
      ).toBeNull();
      expect(
        await prisma.projectGitHubInstallation.findUnique({ where: { projectId: projectB.id } }),
      ).toBeNull();
      const instBAfter = await prisma.gitHubInstallation.findUnique({ where: { id: instB.id } });
      expect(instBAfter?.status).toBe('UNINSTALLED');
    });

    it('transitions repository syncStatus atomically across suspend, unsuspend, local disconnect, OAuth reconnect, and rolls back cleanly on tx failure', async () => {
      const owner = await registerUser('sync-life-owner');
      const inst = await seedInstallation({ userId: owner.id });

      const activeRepoId = '9007199254741901';
      const archivedRepoId = '9007199254741902';
      const disabledRepoId = '9007199254741903';
      const inaccessibleRepoId = '9007199254741904';

      const { fetchFn } = createDiscoveryFetchMock([
        buildRawRepoJsonItem({
          id: activeRepoId,
          name: 'active-service',
          archived: false,
          disabled: false,
        }),
        buildRawRepoJsonItem({
          id: archivedRepoId,
          name: 'archived-service',
          archived: true,
          disabled: false,
        }),
        buildRawRepoJsonItem({
          id: disabledRepoId,
          name: 'disabled-service',
          archived: true,
          disabled: true,
        }),
        buildRawRepoJsonItem({
          id: inaccessibleRepoId,
          name: 'inaccessible-service',
          archived: false,
          disabled: false,
        }),
      ]);
      const { app } = buildApp(fetchFn);

      const pActive = await createProject(owner.accessToken, 'Sync Active Project');
      const pArchived = await createProject(owner.accessToken, 'Sync Archived Project');
      const pDisabled = await createProject(owner.accessToken, 'Sync Disabled Project');
      const pInaccessible = await createProject(owner.accessToken, 'Sync Inaccessible Project');

      await linkInstallation(app, pActive.id, owner.accessToken, inst.githubInstallationId);
      await linkInstallation(app, pArchived.id, owner.accessToken, inst.githubInstallationId);
      await linkInstallation(app, pDisabled.id, owner.accessToken, inst.githubInstallationId);
      await linkInstallation(app, pInaccessible.id, owner.accessToken, inst.githubInstallationId);

      await request(app)
        .put(`/api/v1/projects/${pActive.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: activeRepoId })
        .expect(200);
      await request(app)
        .put(`/api/v1/projects/${pArchived.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: archivedRepoId })
        .expect(200);
      await request(app)
        .put(`/api/v1/projects/${pDisabled.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: disabledRepoId })
        .expect(200);
      await request(app)
        .put(`/api/v1/projects/${pInaccessible.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: inaccessibleRepoId })
        .expect(200);

      // Mark one repository INACCESSIBLE directly to verify suspend/unsuspend never clobbers non-installation sync statuses
      await prisma.projectGitHubRepository.update({
        where: { projectId: pInaccessible.id },
        data: { syncStatus: 'INACCESSIBLE' },
      });

      const sendWebhook = async (action: 'suspend' | 'unsuspend', suspendedAt: string | null) => {
        const deliveryId = `del-sync-${action}-${crypto.randomUUID()}`;
        createdWebhookDeliveryIds.push(deliveryId);
        const payload = `{"action":${JSON.stringify(action)},"installation":{"id":${inst.githubInstallationId.toString()},"app_id":${TEST_APP_ID},"account":{"id":9007199254741999,"login":"sync-org","type":"Organization"},"suspended_at":${JSON.stringify(suspendedAt)}}}`;
        const res = await request(app)
          .post('/api/v1/github/webhooks')
          .set('Content-Type', 'application/json')
          .set('X-GitHub-Event', 'installation')
          .set('X-GitHub-Delivery', deliveryId)
          .set('X-Hub-Signature-256', signWebhookPayload(payload))
          .send(payload);
        expect(res.status).toBe(200);
      };

      const readSyncStatus = async (projectId: string) => {
        const res = await request(app)
          .get(`/api/v1/projects/${projectId}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(res.status).toBe(200);
        return (res.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data
          .repository?.syncStatus;
      };

      // 1. ACTIVE -> SUSPENDED sets ACTIVE/ARCHIVED/DISABLED to INSTALLATION_INACTIVE (preserves INACCESSIBLE)
      await sendWebhook('suspend', '2026-12-07T12:00:00Z');
      expect(await readSyncStatus(pActive.id)).toBe('INSTALLATION_INACTIVE');
      expect(await readSyncStatus(pArchived.id)).toBe('INSTALLATION_INACTIVE');
      expect(await readSyncStatus(pDisabled.id)).toBe('INSTALLATION_INACTIVE');
      expect(await readSyncStatus(pInaccessible.id)).toBe('INACCESSIBLE');

      // 2. SUSPENDED -> ACTIVE restores exact operational syncStatus from persisted archived/disabled flags
      await sendWebhook('unsuspend', null);
      expect(await readSyncStatus(pActive.id)).toBe('ACTIVE');
      expect(await readSyncStatus(pArchived.id)).toBe('ARCHIVED');
      expect(await readSyncStatus(pDisabled.id)).toBe('DISABLED');
      expect(await readSyncStatus(pInaccessible.id)).toBe('INACCESSIBLE');

      // 3. Rollback atomicity: failed transaction rolls back both installation status AND repository syncStatus
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.gitHubInstallation.update({
            where: { id: inst.id },
            data: { status: 'SUSPENDED', suspendedAt: new Date() },
          });
          await tx.projectGitHubRepository.updateMany({
            where: { projectId: pActive.id },
            data: { syncStatus: 'INSTALLATION_INACTIVE' },
          });
          throw new Error('simulated lifecycle tx rollback');
        }),
      ).rejects.toThrow('simulated lifecycle tx rollback');

      expect(
        (await prisma.gitHubInstallation.findUnique({ where: { id: inst.id } }))?.status,
      ).toBe('ACTIVE');
      expect(await readSyncStatus(pActive.id)).toBe('ACTIVE');

      // 4. Local disconnect sets operational selections to INSTALLATION_INACTIVE without deleting links
      const discRes = await request(app)
        .delete(`/api/v1/github/installations/${inst.githubInstallationId.toString()}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(discRes.status).toBe(200);
      expect(await readSyncStatus(pActive.id)).toBe('INSTALLATION_INACTIVE');
      expect(await readSyncStatus(pArchived.id)).toBe('INSTALLATION_INACTIVE');
      expect(await readSyncStatus(pDisabled.id)).toBe('INSTALLATION_INACTIVE');
      expect(await readSyncStatus(pInaccessible.id)).toBe('INACCESSIBLE');

      // 5. GitHub unsuspend webhook while locally DISCONNECTED must keep DISCONNECTED & INSTALLATION_INACTIVE
      await sendWebhook('unsuspend', null);
      expect(
        (await prisma.gitHubInstallation.findUnique({ where: { id: inst.id } }))?.status,
      ).toBe('DISCONNECTED');
      expect(await readSyncStatus(pActive.id)).toBe('INSTALLATION_INACTIVE');

      // 6. Reconnecting via verified OAuth upsert transitions DISCONNECTED -> ACTIVE and restores repository statuses
      await gitHubInstallationRepository.upsertVerifiedInstallation({
        githubInstallationId: inst.githubInstallationId,
        appId: BigInt(TEST_APP_ID),
        accountId: inst.accountId,
        accountLogin: inst.accountLogin,
        accountType: 'ORGANIZATION',
        targetType: 'Organization',
        repositorySelection: 'selected',
        permissions: { contents: 'read', metadata: 'read' },
        connectedByUserId: owner.id,
        connectedGithubUserId: inst.connectedGithubUserId,
        connectedGithubLogin: inst.connectedGithubLogin,
        suspendedAt: null,
      });
      expect(await readSyncStatus(pActive.id)).toBe('ACTIVE');
      expect(await readSyncStatus(pArchived.id)).toBe('ARCHIVED');
      expect(await readSyncStatus(pDisabled.id)).toBe('DISABLED');
      expect(await readSyncStatus(pInaccessible.id)).toBe('INACCESSIBLE');
    });

    it('maintains lifecycle consistency under parallel PUT select vs local disconnect and unlink vs suspend webhook', async () => {
      const owner = await registerUser('conc-life-owner');
      const repoId = '9007199254741950';
      const { fetchFn } = createDiscoveryFetchMock([
        buildRawRepoJsonItem({ id: repoId, name: 'parallel-repo' }),
      ]);
      const { app } = buildApp(fetchFn);

      // Scenario A: Parallel PUT selection vs DELETE local disconnect
      const projectA = await createProject(owner.accessToken, 'Parallel Select Disconnect');
      const instA = await seedInstallation({ userId: owner.id });
      await linkInstallation(app, projectA.id, owner.accessToken, instA.githubInstallationId);

      const [selectRes, discRes] = await Promise.all([
        request(app)
          .put(`/api/v1/projects/${projectA.id}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ repositoryId: repoId }),
        request(app)
          .delete(`/api/v1/github/installations/${instA.githubInstallationId.toString()}`)
          .set('Authorization', `Bearer ${owner.accessToken}`),
      ]);

      expect(discRes.status).toBe(200);
      expect([200, 409]).toContain(selectRes.status);

      const instRowA = await prisma.gitHubInstallation.findUnique({ where: { id: instA.id } });
      expect(instRowA?.status).toBe('DISCONNECTED');
      const repoRowA = await prisma.projectGitHubRepository.findUnique({
        where: { projectId: projectA.id },
      });
      // Regardless of commit order, an inactive installation must NEVER expose an ACTIVE repository selection
      if (selectRes.status === 200) {
        expect(repoRowA?.syncStatus).toBe('INSTALLATION_INACTIVE');
      } else {
        expect(repoRowA).toBeNull();
      }

      // Scenario B: Parallel unlink vs suspend webhook leaves zero orphaned selections and no deadlocks
      const projectB = await createProject(owner.accessToken, 'Parallel Unlink Suspend');
      const instB = await seedInstallation({ userId: owner.id });
      await linkInstallation(app, projectB.id, owner.accessToken, instB.githubInstallationId);
      await request(app)
        .put(`/api/v1/projects/${projectB.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repoId })
        .expect(200);

      const suspDelivery = `del-par-susp-${crypto.randomUUID()}`;
      createdWebhookDeliveryIds.push(suspDelivery);
      const suspPayload = `{"action":"suspend","installation":{"id":${instB.githubInstallationId.toString()},"app_id":${TEST_APP_ID},"account":{"id":9007199254741999,"login":"par-org","type":"Organization"},"suspended_at":"2026-12-07T12:15:00Z"}}`;

      const [unlinkRes, suspRes] = await Promise.all([
        request(app)
          .delete(`/api/v1/projects/${projectB.id}/github/installation`)
          .set('Authorization', `Bearer ${owner.accessToken}`),
        request(app)
          .post('/api/v1/github/webhooks')
          .set('Content-Type', 'application/json')
          .set('X-GitHub-Event', 'installation')
          .set('X-GitHub-Delivery', suspDelivery)
          .set('X-Hub-Signature-256', signWebhookPayload(suspPayload))
          .send(suspPayload),
      ]);

      expect(unlinkRes.status).toBe(200);
      expect(suspRes.status).toBe(200);
      expect(
        await prisma.projectGitHubRepository.findUnique({ where: { projectId: projectB.id } }),
      ).toBeNull();
      expect(
        await prisma.projectGitHubInstallation.findUnique({ where: { projectId: projectB.id } }),
      ).toBeNull();
      expect(
        (await prisma.gitHubInstallation.findUnique({ where: { id: instB.id } }))?.status,
      ).toBe('SUSPENDED');
    });
  });
});

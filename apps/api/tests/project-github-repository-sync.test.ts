import crypto from 'node:crypto';
import {
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type AuthResponse,
  type ProjectDetailDTO,
  type ProjectGitHubConnectionDTO,
  type ProjectGitHubRepositoryConnectionDTO,
  type ProjectGitHubRepositorySyncResponseDTO,
  projectGitHubRepositorySyncResponseDtoSchema,
  type ProjectRole,
} from '@shipit/shared';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { logger } from '../src/config/logger.js';
import {
  createGitHubIntegration,
  FetchGitHubApiClient,
  InMemoryOAuthStateStore,
  parseGitHubEnv,
} from '../src/integrations/github/index.js';
import { gitHubInstallationRepository } from '../src/repositories/githubInstallation.repository.js';
import { prisma } from '../src/repositories/prisma.js';

const TEST_APP_ID = '991122';
const TEST_WEBHOOK_SECRET = 'repo-sync-webhook-secret-991122';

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
  const ownerLogin = params.ownerLogin ?? 'sync-org';
  const fullName = params.fullName ?? `${ownerLogin}/${params.name}`;
  const htmlUrl = params.htmlUrl ?? `https://github.com/${fullName}`;
  return `{"id":${params.id},"node_id":${JSON.stringify(`R_${params.name}`)},"name":${JSON.stringify(params.name)},"full_name":${JSON.stringify(fullName)},"owner":{"id":${params.ownerId ?? '9007199254740995'},"login":${JSON.stringify(ownerLogin)},"type":${JSON.stringify(params.ownerType ?? 'Organization')}},"description":${JSON.stringify(params.description ?? null)},"private":${JSON.stringify(params.isPrivate ?? false)},"default_branch":${JSON.stringify(params.defaultBranch ?? 'main')},"html_url":${JSON.stringify(htmlUrl)},"archived":${JSON.stringify(params.archived ?? false)},"disabled":${JSON.stringify(params.disabled ?? false)}}`;
}

describe('Phase 2.2.6.1 — Repository Synchronization Foundation', () => {
  const keyPair = generateTestKeyPair();
  const githubEnv = parseGitHubEnv({
    GITHUB_APP_ID: TEST_APP_ID,
    GITHUB_APP_CLIENT_ID: 'Iv1.sync991122',
    GITHUB_APP_CLIENT_SECRET: 'sync-client-secret-do-not-leak',
    GITHUB_APP_PRIVATE_KEY: keyPair.privateKey,
    GITHUB_APP_NAME: 'shipit-sync-test-app',
    GITHUB_APP_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
  });

  const baseApp = createApp();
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

  async function registerUser(prefix: string) {
    const email = `${prefix}-${crypto.randomUUID()}@reposync.shipit.local`;
    const res = await request(baseApp).post('/api/v1/auth/register').send({
      name: `RepoSync ${prefix}`,
      email,
      password: 'SyncTestPassword123',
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
    status?: 'ACTIVE' | 'SUSPENDED' | 'DISCONNECTED' | 'UNINSTALLED';
    suspendedAt?: Date | null;
    disconnectedAt?: Date | null;
    uninstalledAt?: Date | null;
  }) {
    const githubInstallationId = params.githubInstallationId ?? createUniqueBigIntId();
    createdInstallationIds.push(githubInstallationId);

    const record = await gitHubInstallationRepository.upsertVerifiedInstallation({
      githubInstallationId,
      appId: BigInt(TEST_APP_ID),
      accountId: createUniqueBigIntId(),
      accountLogin: `sync-org-${githubInstallationId.toString()}`,
      accountType: 'ORGANIZATION',
      targetType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      connectedByUserId: params.userId,
      connectedGithubUserId: createUniqueBigIntId(),
      connectedGithubLogin: 'sync-owner-gh',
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
    const connection = (linkRes.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data;
    expect(connection.connected).toBe(true);

    const selRes = await request(params.app)
      .put(`/api/v1/projects/${params.projectId}/github/repository`)
      .set('Authorization', `Bearer ${params.token}`)
      .send({ repositoryId: params.repositoryId });
    expect(selRes.status).toBe(200);
    return (selRes.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data;
  }

  function createDynamicDiscoveryMock(
    getRepos: () => RawRepoSpec[],
    options?: {
      tokenSecret?: string;
      onRepoDiscoveryRequest?: () => Promise<Response | void> | Response | void;
    },
  ) {
    const tokenSecret = options?.tokenSecret ?? 'ghs_syncTransientSecretNeverPersist991';
    const capturedUrls: string[] = [];

    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      capturedUrls.push(url);

      if (url.includes('/access_tokens')) {
        return new Response(
          JSON.stringify({
            token: tokenSecret,
            expires_at: '2026-12-07T19:30:00Z',
            permissions: { contents: 'read', metadata: 'read' },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (options?.onRepoDiscoveryRequest) {
        const overrideResponse = await options.onRepoDiscoveryRequest();
        if (overrideResponse) {
          return overrideResponse;
        }
      }

      const currentRepos = getRepos();
      const rawItems = currentRepos.map(buildRawRepoJsonItem);
      const body = `{"total_count":${rawItems.length},"repositories":[${rawItems.join(',')}]}`;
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

  describe('Authentication, RBAC, and Route Mount Compatibility', () => {
    it('enforces 401 unauthenticated, RBAC (OWNER/ADMIN allowed, DEVELOPER/VIEWER 403, non-member 404), and /api/projects alias parity', async () => {
      const owner = await registerUser('sync-rbac-owner');
      const admin = await registerUser('sync-rbac-admin');
      const developer = await registerUser('sync-rbac-dev');
      const viewer = await registerUser('sync-rbac-viewer');
      const outsider = await registerUser('sync-rbac-outsider');

      const projectOwner = await createProject(owner.accessToken, 'Sync RBAC Owner Project');
      const projectAdmin = await createProject(owner.accessToken, 'Sync RBAC Admin Project');
      for (const proj of [projectOwner, projectAdmin]) {
        await addProjectMember(owner.accessToken, proj.id, admin.email, 'ADMIN');
        await addProjectMember(owner.accessToken, proj.id, developer.email, 'DEVELOPER');
        await addProjectMember(owner.accessToken, proj.id, viewer.email, 'VIEWER');
      }

      const ownerInst = await seedInstallation({ userId: owner.id });
      const adminInst = await seedInstallation({ userId: admin.id });
      const repoId = '9007199254742001';

      const { fetchFn } = createDynamicDiscoveryMock(() => [
        { id: repoId, name: 'sync-rbac-repo' },
      ]);
      const { app } = buildApp(fetchFn);

      // 1. Unauthenticated -> 401 on both mounts
      for (const prefix of ['/api/v1/projects', '/api/projects']) {
        const unauthRes = await request(app).post(`${prefix}/${projectOwner.id}/github/repository/sync`);
        expect(unauthRes.status).toBe(401);
      }

      await linkAndSelect({
        app,
        projectId: projectOwner.id,
        token: owner.accessToken,
        installationId: ownerInst.githubInstallationId,
        repositoryId: repoId,
      });
      await linkAndSelect({
        app,
        projectId: projectAdmin.id,
        token: admin.accessToken,
        installationId: adminInst.githubInstallationId,
        repositoryId: repoId,
      });

      // 2. Non-member -> hidden 404 PROJECT_NOT_FOUND across both route mounts
      for (const prefix of ['/api/v1/projects', '/api/projects']) {
        const outRes = await request(app)
          .post(`${prefix}/${projectOwner.id}/github/repository/sync`)
          .set('Authorization', `Bearer ${outsider.accessToken}`);
        expect(outRes.status).toBe(404);
        expect((outRes.body as ApiErrorResponse).error.code).toBe('PROJECT_NOT_FOUND');
      }

      // 3. DEVELOPER & VIEWER -> 403 FORBIDDEN_PROJECT_ACTION on both route mounts
      for (const memberToken of [developer.accessToken, viewer.accessToken]) {
        for (const prefix of ['/api/v1/projects', '/api/projects']) {
          const denied = await request(app)
            .post(`${prefix}/${projectOwner.id}/github/repository/sync`)
            .set('Authorization', `Bearer ${memberToken}`);
          expect(denied.status).toBe(403);
          expect((denied.body as ApiErrorResponse).error.code).toBe('FORBIDDEN_PROJECT_ACTION');
        }
      }

      // 4. OWNER succeeds via /api/v1/projects & /api/projects compatibility alias
      const ownerV1 = await request(app)
        .post(`/api/v1/projects/${projectOwner.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(ownerV1.status).toBe(200);
      expect(
        (ownerV1.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data.synced,
      ).toBe(true);

      const ownerAlias = await request(app)
        .post(`/api/projects/${projectOwner.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(ownerAlias.status).toBe(200);
      expect(
        (ownerAlias.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data.outcome,
      ).toBe('SYNCED');

      // 5. ADMIN succeeds on ADMIN-owned linked installation, but cannot sync OWNER-owned installation
      const adminForeignRes = await request(app)
        .post(`/api/v1/projects/${projectOwner.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(adminForeignRes.status).toBe(404);
      expect((adminForeignRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_FOUND',
      );

      const adminOwnRes = await request(app)
        .post(`/api/projects/${projectAdmin.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(adminOwnRes.status).toBe(200);
      expect(
        (adminOwnRes.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data.synced,
      ).toBe(true);

      // 6. Non-existent project & archived project return 404 PROJECT_NOT_FOUND
      const missingProjRes = await request(app)
        .post(`/api/v1/projects/${crypto.randomUUID()}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(missingProjRes.status).toBe(404);
      expect((missingProjRes.body as ApiErrorResponse).error.code).toBe('PROJECT_NOT_FOUND');

      await request(app)
        .delete(`/api/v1/projects/${projectAdmin.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      const archivedProjRes = await request(app)
        .post(`/api/v1/projects/${projectAdmin.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(archivedProjRes.status).toBe(404);
      expect((archivedProjRes.body as ApiErrorResponse).error.code).toBe('PROJECT_NOT_FOUND');
    });
  });

  describe('Authoritative Metadata Sync, Archival/Disabled/Inaccessible Transitions & BigInt Fidelity', () => {
    it('updates renamed/edited metadata, derives ACTIVE/ARCHIVED/DISABLED, preserves >53-bit BigInt IDs, ignores client body, and never leaks tokens', async () => {
      const owner = await registerUser('sync-meta-owner');
      const project = await createProject(owner.accessToken, 'Metadata Sync Project');
      const inst = await seedInstallation({ userId: owner.id });

      const largeRepoId = '9223372036854775807';
      let currentUpstreamRepo: RawRepoSpec = {
        id: largeRepoId,
        name: 'initial-app',
        fullName: 'acme-dev/initial-app',
        ownerLogin: 'acme-dev',
        ownerType: 'Organization',
        description: 'Initial public description',
        isPrivate: false,
        defaultBranch: 'main',
        htmlUrl: 'https://github.com/acme-dev/initial-app',
        archived: false,
        disabled: false,
      };

      const { fetchFn, capturedUrls, tokenSecret } = createDynamicDiscoveryMock(() => [
        currentUpstreamRepo,
      ]);
      const { app } = buildApp(fetchFn);

      const initialSelection = await linkAndSelect({
        app,
        projectId: project.id,
        token: owner.accessToken,
        installationId: inst.githubInstallationId,
        repositoryId: largeRepoId,
      });
      const initialSyncedAtMs = Date.parse(initialSelection.selectedAt!);

      // Mutate upstream metadata (rename, owner transfer to User, description change, private=true, branch=release)
      currentUpstreamRepo = {
        id: largeRepoId,
        name: 'renamed-platform',
        fullName: 'new-owner/renamed-platform',
        ownerLogin: 'new-owner',
        ownerType: 'User',
        description: 'Updated authoritative description',
        isPrivate: true,
        defaultBranch: 'release',
        htmlUrl: 'https://github.com/new-owner/renamed-platform',
        archived: false,
        disabled: false,
      };

      const sync1 = await request(app)
        .post(`/api/v1/projects/${project.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          repositoryId: '111',
          name: 'client-spoofed-name',
          defaultBranch: 'spoofed-branch',
          isPrivate: false,
          htmlUrl: 'https://evil.example.com/spoof',
          syncStatus: 'DELETED',
        });

      expect(sync1.status).toBe(200);
      const data1 = (sync1.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data;
      expect(() => projectGitHubRepositorySyncResponseDtoSchema.parse(data1)).not.toThrow();
      expect(data1).toMatchObject({
        projectId: project.id,
        synced: true,
        outcome: 'SYNCED',
        selectedByUserId: owner.id,
        repository: {
          id: largeRepoId,
          name: 'renamed-platform',
          fullName: 'new-owner/renamed-platform',
          ownerLogin: 'new-owner',
          ownerType: 'USER',
          description: 'Updated authoritative description',
          isPrivate: true,
          defaultBranch: 'release',
          htmlUrl: 'https://github.com/new-owner/renamed-platform',
          archived: false,
          disabled: false,
          syncStatus: 'ACTIVE',
        },
      });
      expect(Date.parse(data1.lastSyncedAt)).toBeGreaterThanOrEqual(initialSyncedAtMs);
      expect(JSON.stringify(sync1.body)).not.toContain(tokenSecret);
      expect(capturedUrls.some((u) => u.includes('/installation/repositories'))).toBe(true);
      expect(capturedUrls.some((u) => /\/repositories\/\d+/.test(u))).toBe(false);

      // Verify PostgreSQL BigInt & metadata updated
      const dbRow1 = await prisma.projectGitHubRepository.findUnique({
        where: { projectId: project.id },
      });
      expect(dbRow1?.githubRepositoryId).toBe(9223372036854775807n);
      expect(dbRow1?.name).toBe('renamed-platform');
      expect(dbRow1?.defaultBranch).toBe('release');
      expect(dbRow1?.isPrivate).toBe(true);
      expect(dbRow1?.selectedByUserId).toBe(owner.id);

      // Upstream marks repository archived with null description -> ARCHIVED
      currentUpstreamRepo = {
        ...currentUpstreamRepo,
        description: null,
        archived: true,
        disabled: false,
      };
      const syncArchived = await request(app)
        .post(`/api/v1/projects/${project.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(syncArchived.status).toBe(200);
      expect(
        (syncArchived.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data
          .repository,
      ).toMatchObject({
        description: null,
        archived: true,
        disabled: false,
        syncStatus: 'ARCHIVED',
      });

      // Upstream disables repository -> DISABLED (takes precedence over archived)
      currentUpstreamRepo = {
        ...currentUpstreamRepo,
        archived: true,
        disabled: true,
      };
      const syncDisabled = await request(app)
        .post(`/api/v1/projects/${project.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(syncDisabled.status).toBe(200);
      expect(
        (syncDisabled.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data
          .repository,
      ).toMatchObject({
        archived: true,
        disabled: true,
        syncStatus: 'DISABLED',
      });

      // Upstream re-enables and unarchives -> ACTIVE
      currentUpstreamRepo = {
        ...currentUpstreamRepo,
        archived: false,
        disabled: false,
      };
      const syncRestored = await request(app)
        .post(`/api/v1/projects/${project.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(syncRestored.status).toBe(200);
      expect(
        (syncRestored.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data
          .repository.syncStatus,
      ).toBe('ACTIVE');
    });

    it('marks missing repository INACCESSIBLE while preserving last known metadata, never claims deletion, and recovers if access returns', async () => {
      const owner = await registerUser('sync-inacc-owner');
      const project = await createProject(owner.accessToken, 'Inaccessible Sync Project');
      const inst = await seedInstallation({ userId: owner.id });

      const targetRepoId = '9007199254742101';
      const otherRepoId = '9007199254742102';
      let repos: RawRepoSpec[] = [
        {
          id: targetRepoId,
          name: 'critical-backend',
          fullName: 'sync-org/critical-backend',
          ownerLogin: 'sync-org',
          ownerType: 'Organization',
          description: 'Preserved last known description',
          isPrivate: true,
          defaultBranch: 'main',
          htmlUrl: 'https://github.com/sync-org/critical-backend',
        },
        { id: otherRepoId, name: 'other-repo' },
      ];

      const { fetchFn } = createDynamicDiscoveryMock(() => repos);
      const { app } = buildApp(fetchFn);

      await linkAndSelect({
        app,
        projectId: project.id,
        token: owner.accessToken,
        installationId: inst.githubInstallationId,
        repositoryId: targetRepoId,
      });

      // Installation loses access to targetRepoId (absent from /installation/repositories)
      repos = [{ id: otherRepoId, name: 'other-repo' }];

      const inaccRes = await request(app)
        .post(`/api/v1/projects/${project.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      expect(inaccRes.status).toBe(200);
      const inaccData = (
        inaccRes.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>
      ).data;
      expect(() => projectGitHubRepositorySyncResponseDtoSchema.parse(inaccData)).not.toThrow();
      expect(inaccData.synced).toBe(false);
      expect(inaccData.outcome).toBe('INACCESSIBLE');
      expect(inaccData.message.toLowerCase()).not.toContain('deleted');
      expect(inaccData.repository).toEqual({
        id: targetRepoId,
        name: 'critical-backend',
        fullName: 'sync-org/critical-backend',
        ownerLogin: 'sync-org',
        ownerType: 'ORGANIZATION',
        description: 'Preserved last known description',
        isPrivate: true,
        defaultBranch: 'main',
        htmlUrl: 'https://github.com/sync-org/critical-backend',
        archived: false,
        disabled: false,
        syncStatus: 'INACCESSIBLE',
      });

      // Verify GET endpoint & DB preserve record + metadata + INACCESSIBLE syncStatus
      const getRes = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(getRes.status).toBe(200);
      const getData = (getRes.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data;
      expect(getData.selected).toBe(true);
      expect(getData.repository?.syncStatus).toBe('INACCESSIBLE');
      expect(getData.repository?.fullName).toBe('sync-org/critical-backend');

      // Re-granting repository access recovers syncStatus back to ACTIVE with refreshed metadata
      repos = [
        {
          id: targetRepoId,
          name: 'critical-backend-v2',
          fullName: 'sync-org/critical-backend-v2',
          description: 'Access restored',
          isPrivate: true,
          defaultBranch: 'develop',
        },
      ];
      const recoverRes = await request(app)
        .post(`/api/v1/projects/${project.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(recoverRes.status).toBe(200);
      expect(
        (recoverRes.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data,
      ).toMatchObject({
        synced: true,
        outcome: 'SYNCED',
        repository: {
          name: 'critical-backend-v2',
          defaultBranch: 'develop',
          syncStatus: 'ACTIVE',
        },
      });
    });

    it('fails closed without marking INACCESSIBLE when upstream repository discovery is truncated at the 20-page safety cap', async () => {
      const owner = await registerUser('sync-trunc-owner');
      const project = await createProject(owner.accessToken, 'Truncated Discovery Sync Project');
      const inst = await seedInstallation({ userId: owner.id });
      const targetRepoId = '9007199254742199';

      let simulateTruncatedCatalog = false;
      const truncatedFetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/access_tokens')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                token: 'ghs_truncatedSyncTokenSecret',
                expires_at: '2026-12-07T19:30:00Z',
              }),
              { status: 201, headers: { 'content-type': 'application/json' } },
            ),
          );
        }

        if (!simulateTruncatedCatalog) {
          const item = buildRawRepoJsonItem({
            id: targetRepoId,
            name: 'truncated-target',
            defaultBranch: 'main',
          });
          return Promise.resolve(
            new Response(`{"total_count":1,"repositories":[${item}]}`, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }

        // Simulate >2,000 accessible repositories (20 pages with rel="next") excluding targetRepoId
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        const fillerId = (9007199254745000n + BigInt(page)).toString();
        const fillerItem = buildRawRepoJsonItem({
          id: fillerId,
          name: `filler-repo-${page}`,
        });
        return Promise.resolve(
          new Response(`{"total_count":2500,"repositories":[${fillerItem}]}`, {
            status: 200,
            headers: {
              'content-type': 'application/json',
              link: `<https://api.github.com/installation/repositories?per_page=100&page=${page + 1}>; rel="next"`,
            },
          }),
        );
      });

      const { app } = buildApp(truncatedFetch);
      const selected = await linkAndSelect({
        app,
        projectId: project.id,
        token: owner.accessToken,
        installationId: inst.githubInstallationId,
        repositoryId: targetRepoId,
      });

      simulateTruncatedCatalog = true;
      const syncRes = await request(app)
        .post(`/api/v1/projects/${project.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      expect(syncRes.status).toBe(502);
      expect((syncRes.body as ApiErrorResponse).error.code).toBe('GITHUB_API_ERROR');

      const dbAfter = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: project.id },
      });
      expect(dbAfter.syncStatus).toBe('ACTIVE');
      expect(dbAfter.lastSyncedAt.toISOString()).toBe(selected.selectedAt);
    });
  });

  describe('Preconditions, Inactive Installations & Upstream Failure Handling', () => {
    it('rejects unlinked projects, missing selections, inactive/suspended/disconnected installations with zero GitHub calls, and maps upstream rate limits/failures safely', async () => {
      const owner = await registerUser('sync-err-owner');
      const projectUnlinked = await createProject(owner.accessToken, 'Unlinked Sync Project');
      const projectNoRepo = await createProject(owner.accessToken, 'No Repo Sync Project');
      const projectMain = await createProject(owner.accessToken, 'Main Error Sync Project');

      const repoId = '9007199254742201';
      let upstreamOverride: (() => Response | Promise<Response>) | null = null;
      const upstreamLeak = 'SENSITIVE_UPSTREAM_BODY_DO_NOT_EXPOSE';

      const { fetchFn, tokenSecret } = createDynamicDiscoveryMock(
        () => [{ id: repoId, name: 'err-repo', defaultBranch: 'main' }],
        {
          onRepoDiscoveryRequest: async () => {
            if (upstreamOverride) {
              return upstreamOverride();
            }
            return undefined;
          },
        },
      );
      const { app } = buildApp(fetchFn);

      // 1. Unlinked project -> 409 PROJECT_GITHUB_INSTALLATION_NOT_LINKED (0 HTTP calls)
      const unlinkedRes = await request(app)
        .post(`/api/v1/projects/${projectUnlinked.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(unlinkedRes.status).toBe(409);
      expect((unlinkedRes.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_INSTALLATION_NOT_LINKED',
      );

      // 2. Linked project with no selected repo -> 409 PROJECT_GITHUB_REPOSITORY_NOT_SELECTED (0 HTTP calls)
      const instNoRepo = await seedInstallation({ userId: owner.id });
      await request(app)
        .put(`/api/v1/projects/${projectNoRepo.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ installationId: instNoRepo.githubInstallationId.toString() })
        .expect(200);

      const noRepoRes = await request(app)
        .post(`/api/v1/projects/${projectNoRepo.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(noRepoRes.status).toBe(409);
      expect((noRepoRes.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_REPOSITORY_NOT_SELECTED',
      );
      expect(fetchFn).not.toHaveBeenCalled();

      // Seed active project + selection on projectMain
      const instMain = await seedInstallation({ userId: owner.id });
      await linkAndSelect({
        app,
        projectId: projectMain.id,
        token: owner.accessToken,
        installationId: instMain.githubInstallationId,
        repositoryId: repoId,
      });

      const callsAfterSelect = fetchFn.mock.calls.length;

      // 3. Suspended installation preserves INSTALLATION_INACTIVE and makes 0 GitHub API calls
      await gitHubInstallationRepository.updateLifecycle(instMain.id, {
        status: 'SUSPENDED',
        suspendedAt: new Date('2026-12-07T15:00:00Z'),
      });
      const suspSyncRes = await request(app)
        .post(`/api/v1/projects/${projectMain.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(suspSyncRes.status).toBe(409);
      expect((suspSyncRes.body as ApiErrorResponse).error.code).toBe('GITHUB_INSTALLATION_NOT_ACTIVE');
      expect(fetchFn).toHaveBeenCalledTimes(callsAfterSelect);
      expect(
        (await prisma.projectGitHubRepository.findUnique({ where: { projectId: projectMain.id } }))
          ?.syncStatus,
      ).toBe('INSTALLATION_INACTIVE');

      // 4. Local disconnect preserves INSTALLATION_INACTIVE and makes 0 GitHub API calls
      await request(app)
        .delete(`/api/v1/github/installations/${instMain.githubInstallationId.toString()}`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      const discSyncRes = await request(app)
        .post(`/api/v1/projects/${projectMain.id}/github/repository/sync`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(discSyncRes.status).toBe(409);
      expect((discSyncRes.body as ApiErrorResponse).error.code).toBe('GITHUB_INSTALLATION_NOT_ACTIVE');
      expect(fetchFn).toHaveBeenCalledTimes(callsAfterSelect);
      expect(
        (await prisma.projectGitHubRepository.findUnique({ where: { projectId: projectMain.id } }))
          ?.syncStatus,
      ).toBe('INSTALLATION_INACTIVE');

      // Reactivate installation -> syncStatus restores to ACTIVE
      await gitHubInstallationRepository.updateLifecycle(instMain.id, {
        status: 'ACTIVE',
        suspendedAt: null,
        disconnectedAt: null,
        uninstalledAt: null,
      });

      // 5. GitHub rate limit (header-only 403 / 429) -> 429 GITHUB_RATE_LIMITED, DB & logs clean
      const warnSpy = vi.spyOn(logger, 'warn');
      const errorSpy = vi.spyOn(logger, 'error');
      try {
        upstreamOverride = () =>
          new Response(JSON.stringify({ message: `${upstreamLeak} Bearer ${tokenSecret}` }), {
            status: 403,
            headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '0' },
          });
        const rateRes = await request(app)
          .post(`/api/v1/projects/${projectMain.id}/github/repository/sync`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(rateRes.status).toBe(429);
        expect((rateRes.body as ApiErrorResponse).error.code).toBe('GITHUB_RATE_LIMITED');
        expect(JSON.stringify(rateRes.body)).not.toContain(upstreamLeak);
        expect(JSON.stringify(rateRes.body)).not.toContain(tokenSecret);
        expect(
          (await prisma.projectGitHubRepository.findUnique({ where: { projectId: projectMain.id } }))
            ?.syncStatus,
        ).toBe('ACTIVE');

        // 6. Upstream 500 -> 502 GITHUB_API_ERROR without leaking upstream body or secrets in responses or logs
        upstreamOverride = () =>
          new Response(JSON.stringify({ message: `${upstreamLeak} Bearer ${tokenSecret}` }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        const err500Res = await request(app)
          .post(`/api/v1/projects/${projectMain.id}/github/repository/sync`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(err500Res.status).toBe(502);
        expect((err500Res.body as ApiErrorResponse).error.code).toBe('GITHUB_API_ERROR');
        expect((err500Res.body as ApiErrorResponse).error.message).toBe(
          'Failed to retrieve GitHub installation repositories',
        );
        expect(JSON.stringify(err500Res.body)).not.toContain(upstreamLeak);
        expect(JSON.stringify(err500Res.body)).not.toContain(tokenSecret);
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(upstreamLeak);
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(tokenSecret);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(upstreamLeak);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(tokenSecret);
        expect(
          (await prisma.projectGitHubRepository.findUnique({ where: { projectId: projectMain.id } }))
            ?.syncStatus,
        ).toBe('ACTIVE');
      } finally {
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });

  describe('Concurrency Races, Stale-State Protection & Rollback Atomicity', () => {
    it('prevents stale sync from recreating unlinked/deleted selections, overwriting newer repository replacements, or overwriting inactive installations', async () => {
      const owner = await registerUser('sync-race-owner');
      const repoIdA = '9007199254742301';
      const repoIdB = '9007199254742302';

      async function runSyncRace(
        onInFlightSyncHttp: (params: {
          app: ReturnType<typeof createApp>;
          projectId: string;
          instId: bigint;
          instDbId: string;
        }) => Promise<void>,
      ) {
        const project = await createProject(owner.accessToken, `SyncRace-${crypto.randomUUID()}`);
        const inst = await seedInstallation({ userId: owner.id });

        let interceptNextDiscovery = false;
        let injected = false;
        const appHolder: { current?: ReturnType<typeof createApp> } = {};

        const { fetchFn } = createDynamicDiscoveryMock(
          () => [
            {
              id: repoIdA,
              name: 'repo-a-updated-during-sync',
              defaultBranch: 'stale-branch',
              description: 'Updated upstream during race',
            },
            {
              id: repoIdB,
              name: 'repo-b-newer',
              defaultBranch: 'main',
              description: 'Newer replacement repository',
            },
          ],
          {
            onRepoDiscoveryRequest: async () => {
              if (interceptNextDiscovery && !injected && appHolder.current) {
                injected = true;
                await onInFlightSyncHttp({
                  app: appHolder.current,
                  projectId: project.id,
                  instId: inst.githubInstallationId,
                  instDbId: inst.id,
                });
              }
              return undefined;
            },
          },
        );

        const { app } = buildApp(fetchFn);
        appHolder.current = app;

        await linkAndSelect({
          app,
          projectId: project.id,
          token: owner.accessToken,
          installationId: inst.githubInstallationId,
          repositoryId: repoIdA,
        });

        interceptNextDiscovery = true;
        const syncRes = await request(app)
          .post(`/api/v1/projects/${project.id}/github/repository/sync`)
          .set('Authorization', `Bearer ${owner.accessToken}`);

        return { syncRes, projectId: project.id, instId: inst.githubInstallationId, instDbId: inst.id };
      }

      // 1. Concurrent sync vs unlink -> 409 PROJECT_GITHUB_INSTALLATION_NOT_LINKED (deleted link/repo stays deleted)
      const unlinkRace = await runSyncRace(async ({ app, projectId }) => {
        const res = await request(app)
          .delete(`/api/v1/projects/${projectId}/github/installation`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(res.status).toBe(200);
      });
      expect(unlinkRace.syncRes.status).toBe(409);
      expect((unlinkRace.syncRes.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_INSTALLATION_NOT_LINKED',
      );
      expect(
        await prisma.projectGitHubRepository.findUnique({ where: { projectId: unlinkRace.projectId } }),
      ).toBeNull();

      // 2. Concurrent sync vs local disconnect -> 409 GITHUB_INSTALLATION_NOT_ACTIVE (INSTALLATION_INACTIVE preserved)
      const discRace = await runSyncRace(async ({ app, instId }) => {
        const res = await request(app)
          .delete(`/api/v1/github/installations/${instId.toString()}`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(res.status).toBe(200);
      });
      expect(discRace.syncRes.status).toBe(409);
      expect((discRace.syncRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_ACTIVE',
      );
      expect(
        (
          await prisma.projectGitHubRepository.findUnique({
            where: { projectId: discRace.projectId },
          })
        )?.syncStatus,
      ).toBe('INSTALLATION_INACTIVE');

      // 3. Concurrent sync vs installation.suspend webhook -> 409 GITHUB_INSTALLATION_NOT_ACTIVE (INSTALLATION_INACTIVE preserved)
      const suspRace = await runSyncRace(async ({ app, instId }) => {
        const deliveryId = `del-sync-susp-${crypto.randomUUID()}`;
        createdWebhookDeliveryIds.push(deliveryId);
        const payload = `{"action":"suspend","installation":{"id":${instId.toString()},"app_id":${TEST_APP_ID},"account":{"id":9007199254741999,"login":"race-sync-org","type":"Organization"},"suspended_at":"2026-12-07T17:00:00Z"}}`;
        const res = await request(app)
          .post('/api/v1/github/webhooks')
          .set('Content-Type', 'application/json')
          .set('X-GitHub-Event', 'installation')
          .set('X-GitHub-Delivery', deliveryId)
          .set('X-Hub-Signature-256', signWebhookPayload(payload))
          .send(payload);
        expect(res.status).toBe(200);
      });
      expect(suspRace.syncRes.status).toBe(409);
      expect((suspRace.syncRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_ACTIVE',
      );
      expect(
        (
          await prisma.projectGitHubRepository.findUnique({
            where: { projectId: suspRace.projectId },
          })
        )?.syncStatus,
      ).toBe('INSTALLATION_INACTIVE');

      // 4. Concurrent sync vs repository replacement -> 409 PROJECT_GITHUB_REPOSITORY_CHANGED (newer Repo B preserved)
      const replaceRace = await runSyncRace(async ({ app, projectId }) => {
        const replaceRes = await request(app)
          .put(`/api/v1/projects/${projectId}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ repositoryId: repoIdB });
        expect(replaceRes.status).toBe(200);
      });
      expect(replaceRace.syncRes.status).toBe(409);
      expect((replaceRace.syncRes.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_REPOSITORY_CHANGED',
      );
      const repoAfterReplaceRace = await prisma.projectGitHubRepository.findUnique({
        where: { projectId: replaceRace.projectId },
      });
      expect(repoAfterReplaceRace?.githubRepositoryId).toBe(BigInt(repoIdB));
      expect(repoAfterReplaceRace?.name).toBe('repo-b-newer');

      // 5. Concurrent sync vs DELETE selection -> 409 PROJECT_GITHUB_REPOSITORY_NOT_SELECTED (selection stays deleted)
      const deleteRace = await runSyncRace(async ({ app, projectId }) => {
        const delRes = await request(app)
          .delete(`/api/v1/projects/${projectId}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(delRes.status).toBe(200);
      });
      expect(deleteRace.syncRes.status).toBe(409);
      expect((deleteRace.syncRes.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_REPOSITORY_NOT_SELECTED',
      );
      expect(
        await prisma.projectGitHubRepository.findUnique({ where: { projectId: deleteRace.projectId } }),
      ).toBeNull();
    });

    it('rolls back partial sync mutations cleanly if a transaction failure occurs before commit', async () => {
      const owner = await registerUser('sync-rollback-owner');
      const project = await createProject(owner.accessToken, 'Sync Rollback Project');
      const inst = await seedInstallation({ userId: owner.id });
      const repoId = '9007199254742401';

      const { fetchFn } = createDynamicDiscoveryMock(() => [
        { id: repoId, name: 'rollback-repo', defaultBranch: 'main' },
      ]);
      const { app } = buildApp(fetchFn);

      await linkAndSelect({
        app,
        projectId: project.id,
        token: owner.accessToken,
        installationId: inst.githubInstallationId,
        repositoryId: repoId,
      });

      const beforeRow = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: project.id },
      });

      await expect(
        prisma.$transaction(async (tx) => {
          await tx.projectGitHubRepository.update({
            where: { projectId: project.id },
            data: {
              name: 'partial-uncommitted-rename',
              defaultBranch: 'partial-branch',
              syncStatus: 'INACCESSIBLE',
              lastSyncedAt: new Date(beforeRow.lastSyncedAt.getTime() + 60_000),
            },
          });
          throw new Error('simulated failure after repository sync update');
        }),
      ).rejects.toThrow('simulated failure after repository sync update');

      const afterRow = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: project.id },
      });
      expect(afterRow.name).toBe(beforeRow.name);
      expect(afterRow.defaultBranch).toBe(beforeRow.defaultBranch);
      expect(afterRow.syncStatus).toBe(beforeRow.syncStatus);
      expect(afterRow.lastSyncedAt.getTime()).toBe(beforeRow.lastSyncedAt.getTime());
    });

    it('serializes concurrent sync requests for the same selected repository without corrupting metadata or timestamps', async () => {
      const owner = await registerUser('sync-parallel-owner');
      const project = await createProject(owner.accessToken, 'Parallel Sync Same Repo Project');
      const inst = await seedInstallation({ userId: owner.id });
      const repoId = '9007199254742501';

      let discoveryCall = 0;
      const { fetchFn } = createDynamicDiscoveryMock(() => {
        discoveryCall += 1;
        if (discoveryCall === 1) {
          return [{ id: repoId, name: 'parallel-repo', defaultBranch: 'main', description: 'Init' }];
        }
        if (discoveryCall === 2) {
          return [
            {
              id: repoId,
              name: 'parallel-repo-v1',
              defaultBranch: 'release-1',
              description: 'Snapshot 1',
            },
          ];
        }
        return [
          {
            id: repoId,
            name: 'parallel-repo-v2',
            defaultBranch: 'release-2',
            description: 'Snapshot 2',
          },
        ];
      });
      const { app } = buildApp(fetchFn);

      const initial = await linkAndSelect({
        app,
        projectId: project.id,
        token: owner.accessToken,
        installationId: inst.githubInstallationId,
        repositoryId: repoId,
      });
      const initialTs = Date.parse(initial.selectedAt!);

      const [syncA, syncB] = await Promise.all([
        request(app)
          .post(`/api/v1/projects/${project.id}/github/repository/sync`)
          .set('Authorization', `Bearer ${owner.accessToken}`),
        request(app)
          .post(`/api/v1/projects/${project.id}/github/repository/sync`)
          .set('Authorization', `Bearer ${owner.accessToken}`),
      ]);

      expect(syncA.status).toBe(200);
      expect(syncB.status).toBe(200);
      const dataA = (syncA.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data;
      const dataB = (syncB.body as ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO>).data;
      expect(dataA.synced).toBe(true);
      expect(dataB.synced).toBe(true);

      const finalRows = await prisma.projectGitHubRepository.findMany({
        where: { projectId: project.id },
      });
      expect(finalRows).toHaveLength(1);
      const finalRow = finalRows[0]!;
      expect(finalRow.githubRepositoryId).toBe(BigInt(repoId));
      expect(finalRow.lastSyncedAt.getTime()).toBeGreaterThanOrEqual(initialTs);

      // Persisted metadata must match a single coherent snapshot (never mixed fields)
      const validSnapshots = [
        { name: 'parallel-repo-v1', branch: 'release-1', desc: 'Snapshot 1' },
        { name: 'parallel-repo-v2', branch: 'release-2', desc: 'Snapshot 2' },
      ];
      expect(validSnapshots).toContainEqual({
        name: finalRow.name,
        branch: finalRow.defaultBranch,
        desc: finalRow.description,
      });
    });
  });
});

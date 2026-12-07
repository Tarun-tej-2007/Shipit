import crypto from 'node:crypto';
import type {
  ApiErrorResponse,
  ApiSuccessResponse,
  AuthResponse,
  GitHubWebhookAckDTO,
  ProjectDetailDTO,
  ProjectGitHubRepositoryConnectionDTO,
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
import { gitHubWebhookRepository } from '../src/repositories/githubWebhook.repository.js';
import { prisma } from '../src/repositories/prisma.js';

const TEST_APP_ID = '778811';
const TEST_WEBHOOK_SECRET = 'auto-repo-sync-whsec-778811';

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

function signWebhookBody(rawBody: string, secret = TEST_WEBHOOK_SECRET): string {
  const hex = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return `sha256=${hex}`;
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
  const ownerLogin = params.ownerLogin ?? 'auto-sync-org';
  const fullName = params.fullName ?? `${ownerLogin}/${params.name}`;
  const htmlUrl = params.htmlUrl ?? `https://github.com/${fullName}`;
  return `{"id":${params.id},"node_id":${JSON.stringify(`R_${params.name}`)},"name":${JSON.stringify(params.name)},"full_name":${JSON.stringify(fullName)},"owner":{"id":${params.ownerId ?? '9007199254740995'},"login":${JSON.stringify(ownerLogin)},"type":${JSON.stringify(params.ownerType ?? 'Organization')}},"description":${JSON.stringify(params.description ?? null)},"private":${JSON.stringify(params.isPrivate ?? false)},"default_branch":${JSON.stringify(params.defaultBranch ?? 'main')},"html_url":${JSON.stringify(htmlUrl)},"archived":${JSON.stringify(params.archived ?? false)},"disabled":${JSON.stringify(params.disabled ?? false)}}`;
}

describe('Phase 2.2.6.2 — Automatic Repository Synchronization Webhooks', () => {
  const keyPair = generateTestKeyPair();
  const githubEnv = parseGitHubEnv({
    GITHUB_APP_ID: TEST_APP_ID,
    GITHUB_APP_CLIENT_ID: 'Iv1.autosync778811',
    GITHUB_APP_CLIENT_SECRET: 'autosync-client-secret-do-not-leak',
    GITHUB_APP_PRIVATE_KEY: keyPair.privateKey,
    GITHUB_APP_NAME: 'shipit-autosync-test-app',
    GITHUB_APP_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
  });

  const baseApp = createApp();
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdInstallationIds: bigint[] = [];
  const createdDeliveryIds: string[] = [];

  function newDeliveryId(prefix = 'auto-deliv'): string {
    const id = `${prefix}-${crypto.randomUUID()}`;
    createdDeliveryIds.push(id);
    return id;
  }

  function buildConfiguredApp(
    getRepos: () => RawRepoSpec[],
    options?: {
      tokenSecret?: string;
      onRepoDiscoveryRequest?: () => Promise<Response | void> | Response | void;
    },
  ) {
    const tokenSecret = options?.tokenSecret ?? 'ghs_webhookAutoSyncSecret778811';
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

      if (url.includes('/access_tokens')) {
        return new Response(
          JSON.stringify({
            token: tokenSecret,
            expires_at: '2026-12-07T21:00:00Z',
            permissions: { contents: 'read', metadata: 'read' },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (options?.onRepoDiscoveryRequest) {
        const override = await options.onRepoDiscoveryRequest();
        if (override) {
          return override;
        }
      }

      const items = getRepos().map(buildRawRepoJsonItem);
      const body = `{"total_count":${items.length},"repositories":[${items.join(',')}]}`;
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const integration = createGitHubIntegration(githubEnv, {
      stateStore: new InMemoryOAuthStateStore(false),
      apiClient: new FetchGitHubApiClient({ fetchFn }),
    });
    const app = createApp({
      gitHubInstallationService: integration.installationService,
      gitHubWebhookService: integration.webhookService,
      gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
    });

    return { app, integration, fetchFn, tokenSecret };
  }

  async function registerUser(prefix: string) {
    const email = `${prefix}-${crypto.randomUUID()}@autosync.shipit.local`;
    const res = await request(baseApp).post('/api/v1/auth/register').send({
      name: `AutoSync ${prefix}`,
      email,
      password: 'AutoSyncPassword123',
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

  async function seedInstallation(params: {
    userId: string;
    appId?: bigint;
    status?: 'ACTIVE' | 'SUSPENDED' | 'DISCONNECTED' | 'UNINSTALLED';
    suspendedAt?: Date | null;
    disconnectedAt?: Date | null;
    uninstalledAt?: Date | null;
  }) {
    const githubInstallationId = createUniqueBigIntId();
    createdInstallationIds.push(githubInstallationId);

    const record = await gitHubInstallationRepository.upsertVerifiedInstallation({
      githubInstallationId,
      appId: params.appId ?? BigInt(TEST_APP_ID),
      accountId: createUniqueBigIntId(),
      accountLogin: `autosync-org-${githubInstallationId.toString()}`,
      accountType: 'ORGANIZATION',
      targetType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      connectedByUserId: params.userId,
      connectedGithubUserId: createUniqueBigIntId(),
      connectedGithubLogin: 'autosync-owner-gh',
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
    await request(params.app)
      .put(`/api/v1/projects/${params.projectId}/github/installation`)
      .set('Authorization', `Bearer ${params.token}`)
      .send({ installationId: params.installationId.toString() })
      .expect(200);

    await request(params.app)
      .put(`/api/v1/projects/${params.projectId}/github/repository`)
      .set('Authorization', `Bearer ${params.token}`)
      .send({ repositoryId: params.repositoryId })
      .expect(200);
  }

  function sendWebhook(params: {
    app: ReturnType<typeof createApp>;
    event: 'repository' | 'installation_repositories' | 'installation';
    deliveryId: string;
    payload: string;
    signatureOverride?: string;
  }) {
    return request(params.app)
      .post('/api/v1/github/webhooks')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', params.event)
      .set('X-GitHub-Delivery', params.deliveryId)
      .set('X-Hub-Signature-256', params.signatureOverride ?? signWebhookBody(params.payload))
      .send(params.payload);
  }

  afterAll(async () => {
    if (createdProjectIds.length > 0) {
      await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } });
    }
    if (createdDeliveryIds.length > 0) {
      await prisma.gitHubWebhookDelivery.deleteMany({
        where: { deliveryId: { in: createdDeliveryIds } },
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

  describe('Repository Lifecycle Webhook Events (renamed, edited, archived, unarchived, deleted)', () => {
    it('reconciles authoritative metadata on renamed, edited, archived, unarchived, and marks deleted without allowing subsequent resurrection', async () => {
      const owner = await registerUser('repo-wh-owner');
      const project = await createProject(owner.accessToken, 'Webhook Repo Lifecycle Project');
      const inst = await seedInstallation({ userId: owner.id });

      const largeRepoId = '9223372036854775807';
      let currentRepo: RawRepoSpec = {
        id: largeRepoId,
        name: 'initial-repo',
        fullName: 'auto-sync-org/initial-repo',
        ownerLogin: 'auto-sync-org',
        ownerType: 'Organization',
        description: 'Initial description',
        isPrivate: false,
        defaultBranch: 'main',
        htmlUrl: 'https://github.com/auto-sync-org/initial-repo',
        archived: false,
        disabled: false,
      };

      const { app } = buildConfiguredApp(() => [currentRepo]);
      await linkAndSelect({
        app,
        projectId: project.id,
        token: owner.accessToken,
        installationId: inst.githubInstallationId,
        repositoryId: largeRepoId,
      });

      // 1. repository.renamed reconciles authoritative GitHub discovery data (ignores spoofed/stale payload metadata)
      currentRepo = {
        ...currentRepo,
        name: 'authoritative-renamed',
        fullName: 'new-gh-owner/authoritative-renamed',
        ownerLogin: 'new-gh-owner',
        ownerType: 'User',
        defaultBranch: 'main',
        htmlUrl: 'https://github.com/new-gh-owner/authoritative-renamed',
      };
      const renamePayload = `{"action":"renamed","installation":{"id":${inst.githubInstallationId.toString()}},"repository":{"id":${largeRepoId},"name":"stale-webhook-payload-name","full_name":"stale/stale","default_branch":"wrong-branch"}}`;
      const renameRes = await sendWebhook({
        app,
        event: 'repository',
        deliveryId: newDeliveryId('repo-rename'),
        payload: renamePayload,
      });
      expect(renameRes.status).toBe(200);
      expect((renameRes.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status).toBe(
        'processed',
      );

      let getRes = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(
        (getRes.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data.repository,
      ).toMatchObject({
        id: largeRepoId,
        name: 'authoritative-renamed',
        fullName: 'new-gh-owner/authoritative-renamed',
        ownerLogin: 'new-gh-owner',
        ownerType: 'USER',
        syncStatus: 'ACTIVE',
      });

      // 2. repository.edited updates description, defaultBranch, isPrivate
      currentRepo = {
        ...currentRepo,
        description: 'Edited via authoritative sync',
        defaultBranch: 'production',
        isPrivate: true,
      };
      const editPayload = `{"action":"edited","installation":{"id":${inst.githubInstallationId.toString()}},"repository":{"id":${largeRepoId}}}`;
      expect(
        (
          await sendWebhook({
            app,
            event: 'repository',
            deliveryId: newDeliveryId('repo-edit'),
            payload: editPayload,
          })
        ).status,
      ).toBe(200);

      getRes = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(
        (getRes.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data.repository,
      ).toMatchObject({
        description: 'Edited via authoritative sync',
        defaultBranch: 'production',
        isPrivate: true,
        syncStatus: 'ACTIVE',
      });

      // 3. repository.archived transitions to ARCHIVED
      currentRepo = { ...currentRepo, archived: true };
      await sendWebhook({
        app,
        event: 'repository',
        deliveryId: newDeliveryId('repo-arch'),
        payload: `{"action":"archived","installation":{"id":${inst.githubInstallationId.toString()}},"repository":{"id":${largeRepoId}}}`,
      }).expect(200);

      getRes = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(
        (getRes.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data.repository,
      ).toMatchObject({ archived: true, syncStatus: 'ARCHIVED' });

      // 4. repository.unarchived restores ACTIVE
      currentRepo = { ...currentRepo, archived: false };
      await sendWebhook({
        app,
        event: 'repository',
        deliveryId: newDeliveryId('repo-unarch'),
        payload: `{"action":"unarchived","installation":{"id":${inst.githubInstallationId.toString()}},"repository":{"id":${largeRepoId}}}`,
      }).expect(200);

      getRes = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(
        (getRes.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data.repository,
      ).toMatchObject({ archived: false, syncStatus: 'ACTIVE' });

      // 5. repository.deleted transitions to DELETED and preserves last-known metadata
      await sendWebhook({
        app,
        event: 'repository',
        deliveryId: newDeliveryId('repo-del'),
        payload: `{"action":"deleted","installation":{"id":${inst.githubInstallationId.toString()}},"repository":{"id":${largeRepoId}}}`,
      }).expect(200);

      getRes = await request(app)
        .get(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(
        (getRes.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>).data.repository,
      ).toMatchObject({
        id: largeRepoId,
        name: 'authoritative-renamed',
        fullName: 'new-gh-owner/authoritative-renamed',
        defaultBranch: 'production',
        isPrivate: true,
        description: 'Edited via authoritative sync',
        syncStatus: 'DELETED',
      });

      // 6. Subsequent edited / unarchived / added / removed events must NEVER overwrite DELETED
      for (const followUp of [
        {
          event: 'repository' as const,
          payload: `{"action":"edited","installation":{"id":${inst.githubInstallationId.toString()}},"repository":{"id":${largeRepoId}}}`,
        },
        {
          event: 'installation_repositories' as const,
          payload: `{"action":"added","installation":{"id":${inst.githubInstallationId.toString()},"app_id":${TEST_APP_ID}},"repositories_added":[{"id":${largeRepoId}}]}`,
        },
        {
          event: 'installation_repositories' as const,
          payload: `{"action":"removed","installation":{"id":${inst.githubInstallationId.toString()},"app_id":${TEST_APP_ID}},"repositories_removed":[{"id":${largeRepoId}}]}`,
        },
      ]) {
        await sendWebhook({
          app,
          event: followUp.event,
          deliveryId: newDeliveryId('post-del'),
          payload: followUp.payload,
        }).expect(200);
      }

      const rowAfterFollowUps = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: project.id },
      });
      expect(rowAfterFollowUps.syncStatus).toBe('DELETED');
    });
  });

  describe('Installation Repository Events (added & removed)', () => {
    it('marks selected repository INACCESSIBLE on removed, restores ACTIVE/ARCHIVED/DISABLED on added, and ignores unselected repositories', async () => {
      const owner = await registerUser('inst-repos-owner');
      const pActive = await createProject(owner.accessToken, 'Added Active Repo Project');
      const pArchived = await createProject(owner.accessToken, 'Added Archived Repo Project');
      const pDisabled = await createProject(owner.accessToken, 'Added Disabled Repo Project');

      const inst = await seedInstallation({ userId: owner.id });

      const idActive = '9007199254743001';
      const idArchived = '9007199254743002';
      const idDisabled = '9007199254743003';
      const idUnselected = '9007199254743004';

      let liveRepos: RawRepoSpec[] = [
        {
          id: idActive,
          name: 'sel-active',
          defaultBranch: 'main',
          description: 'Active preserved description',
          isPrivate: true,
        },
        { id: idArchived, name: 'sel-archived', archived: true, disabled: false },
        { id: idDisabled, name: 'sel-disabled', archived: true, disabled: true },
        { id: idUnselected, name: 'never-selected' },
      ];

      const { app, fetchFn } = buildConfiguredApp(() => liveRepos);
      for (const [proj, repoId] of [
        [pActive, idActive],
        [pArchived, idArchived],
        [pDisabled, idDisabled],
      ] as const) {
        await linkAndSelect({
          app,
          projectId: proj.id,
          token: owner.accessToken,
          installationId: inst.githubInstallationId,
          repositoryId: repoId,
        });
      }

      // 1. Removed webhook for an unselected repository makes 0 discovery HTTP calls and creates 0 selections
      const callsBeforeUnselected = fetchFn.mock.calls.length;
      const unselectedRes = await sendWebhook({
        app,
        event: 'installation_repositories',
        deliveryId: newDeliveryId('unselected-add'),
        payload: `{"action":"added","installation":{"id":${inst.githubInstallationId.toString()},"app_id":${TEST_APP_ID}},"repositories_added":[{"id":${idUnselected}}]}`,
      });
      expect(unselectedRes.status).toBe(200);
      expect(fetchFn).toHaveBeenCalledTimes(callsBeforeUnselected);
      expect(
        await prisma.projectGitHubRepository.findMany({
          where: { githubRepositoryId: BigInt(idUnselected) },
        }),
      ).toHaveLength(0);

      // 2. Removed webhook when GitHub confirms repos are absent -> INACCESSIBLE preserving metadata
      liveRepos = [{ id: idUnselected, name: 'never-selected' }];
      const removedRes = await sendWebhook({
        app,
        event: 'installation_repositories',
        deliveryId: newDeliveryId('repos-removed'),
        payload: `{"action":"removed","installation":{"id":${inst.githubInstallationId.toString()},"app_id":${TEST_APP_ID}},"repositories_removed":[{"id":${idActive}},{"id":${idArchived}},{"id":${idDisabled}}]}`,
      });
      expect(removedRes.status).toBe(200);

      for (const proj of [pActive, pArchived, pDisabled]) {
        const row = await prisma.projectGitHubRepository.findUniqueOrThrow({
          where: { projectId: proj.id },
        });
        expect(row.syncStatus).toBe('INACCESSIBLE');
      }
      const preservedActive = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: pActive.id },
      });
      expect(preservedActive.name).toBe('sel-active');
      expect(preservedActive.description).toBe('Active preserved description');
      expect(preservedActive.defaultBranch).toBe('main');
      expect(preservedActive.isPrivate).toBe(true);

      // 3. Added webhook restores ACTIVE, ARCHIVED, and DISABLED precedence with refreshed metadata
      liveRepos = [
        {
          id: idActive,
          name: 'sel-active-readded',
          defaultBranch: 'trunk',
          description: 'Restored and refreshed',
          archived: false,
          disabled: false,
        },
        { id: idArchived, name: 'sel-archived', archived: true, disabled: false },
        { id: idDisabled, name: 'sel-disabled', archived: true, disabled: true },
      ];
      const addedRes = await sendWebhook({
        app,
        event: 'installation_repositories',
        deliveryId: newDeliveryId('repos-added'),
        payload: `{"action":"added","installation":{"id":${inst.githubInstallationId.toString()},"app_id":${TEST_APP_ID}},"repositories_added":[{"id":${idActive}},{"id":${idArchived}},{"id":${idDisabled}},{"id":${idUnselected}}]}`,
      });
      expect(addedRes.status).toBe(200);

      const restoredActive = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: pActive.id },
      });
      expect(restoredActive.syncStatus).toBe('ACTIVE');
      expect(restoredActive.name).toBe('sel-active-readded');
      expect(restoredActive.defaultBranch).toBe('trunk');
      expect(restoredActive.description).toBe('Restored and refreshed');

      expect(
        (
          await prisma.projectGitHubRepository.findUniqueOrThrow({
            where: { projectId: pArchived.id },
          })
        ).syncStatus,
      ).toBe('ARCHIVED');

      expect(
        (
          await prisma.projectGitHubRepository.findUniqueOrThrow({
            where: { projectId: pDisabled.id },
          })
        ).syncStatus,
      ).toBe('DISABLED');

      expect(
        await prisma.projectGitHubRepository.findMany({
          where: { githubRepositoryId: BigInt(idUnselected) },
        }),
      ).toHaveLength(0);
    });
  });

  describe('Security, Deduplication, Retries & Inactive Installations', () => {
    it('rejects invalid signatures/app mismatches, deduplicates deliveries, supports failed retries, never logs secrets, and ignores inactive installations', async () => {
      const owner = await registerUser('sec-wh-owner');
      const project = await createProject(owner.accessToken, 'Webhook Security & Retry Project');
      const inst = await seedInstallation({ userId: owner.id });
      const wrongAppInst = await seedInstallation({ userId: owner.id, appId: BigInt(TEST_APP_ID) + 1n });

      const repoId = '9007199254743101';
      let failUpstream = false;
      const upstreamLeak = 'SENSITIVE_WEBHOOK_UPSTREAM_BODY_DO_NOT_LOG';
      let currentName = 'initial-sec-repo';

      const { app, fetchFn, tokenSecret } = buildConfiguredApp(
        () => [{ id: repoId, name: currentName }],
        {
          onRepoDiscoveryRequest: () => {
            if (failUpstream) {
              return new Response(
                JSON.stringify({ message: `${upstreamLeak} Bearer ${tokenSecret}` }),
                { status: 500, headers: { 'content-type': 'application/json' } },
              );
            }
            return undefined;
          },
        },
      );

      await linkAndSelect({
        app,
        projectId: project.id,
        token: owner.accessToken,
        installationId: inst.githubInstallationId,
        repositoryId: repoId,
      });

      // 1. Invalid signature -> 401 INVALID_WEBHOOK_SIGNATURE
      const invalidSigDelivery = newDeliveryId('bad-sig');
      const badSigRes = await sendWebhook({
        app,
        event: 'repository',
        deliveryId: invalidSigDelivery,
        payload: `{"action":"renamed","installation":{"id":${inst.githubInstallationId.toString()}},"repository":{"id":${repoId}}}`,
        signatureOverride: `sha256=${'a'.repeat(64)}`,
      });
      expect(badSigRes.status).toBe(401);
      expect((badSigRes.body as ApiErrorResponse).error.code).toBe('INVALID_WEBHOOK_SIGNATURE');
      expect(await gitHubWebhookRepository.findDeliveryById(invalidSigDelivery)).toBeNull();

      // 2. Mismatched app_id (in payload OR persisted installation) -> 403 GITHUB_WEBHOOK_APP_MISMATCH
      const mismatchPayloadRes = await sendWebhook({
        app,
        event: 'installation_repositories',
        deliveryId: newDeliveryId('app-mismatch-payload'),
        payload: `{"action":"added","installation":{"id":${inst.githubInstallationId.toString()},"app_id":12345},"repositories_added":[{"id":${repoId}}]}`,
      });
      expect(mismatchPayloadRes.status).toBe(403);
      expect((mismatchPayloadRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_WEBHOOK_APP_MISMATCH',
      );

      const mismatchDbRes = await sendWebhook({
        app,
        event: 'repository',
        deliveryId: newDeliveryId('app-mismatch-db'),
        payload: `{"action":"edited","installation":{"id":${wrongAppInst.githubInstallationId.toString()}},"repository":{"id":${repoId}}}`,
      });
      expect(mismatchDbRes.status).toBe(403);
      expect((mismatchDbRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_WEBHOOK_APP_MISMATCH',
      );

      // 3. Unknown installation -> 200 ignored unknown_installation
      const unknownRes = await sendWebhook({
        app,
        event: 'repository',
        deliveryId: newDeliveryId('unknown-inst'),
        payload: `{"action":"edited","installation":{"id":${createUniqueBigIntId().toString()}},"repository":{"id":${repoId}}}`,
      });
      expect(unknownRes.status).toBe(200);
      expect((unknownRes.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data).toMatchObject({
        status: 'ignored',
        reason: 'unknown_installation',
      });

      // 4. Failed upstream reconciliation leaves delivery unmarked so retry succeeds, and logs never expose secrets
      const warnSpy = vi.spyOn(logger, 'warn');
      const errorSpy = vi.spyOn(logger, 'error');
      const retryableDeliveryId = newDeliveryId('retryable');
      const retryPayload = `{"action":"renamed","installation":{"id":${inst.githubInstallationId.toString()}},"repository":{"id":${repoId}}}`;

      try {
        failUpstream = true;
        currentName = 'retried-success-name';
        const failRes = await sendWebhook({
          app,
          event: 'repository',
          deliveryId: retryableDeliveryId,
          payload: retryPayload,
        });
        expect(failRes.status).toBe(502);
        expect(JSON.stringify(failRes.body)).not.toContain(tokenSecret);
        expect(JSON.stringify(failRes.body)).not.toContain(upstreamLeak);
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(tokenSecret);
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(upstreamLeak);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(tokenSecret);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(upstreamLeak);
        expect(await gitHubWebhookRepository.findDeliveryById(retryableDeliveryId)).toBeNull();
      } finally {
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }

      failUpstream = false;
      const retryOkRes = await sendWebhook({
        app,
        event: 'repository',
        deliveryId: retryableDeliveryId,
        payload: retryPayload,
      });
      expect(retryOkRes.status).toBe(200);
      expect((retryOkRes.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status).toBe(
        'processed',
      );
      expect(
        (
          await prisma.projectGitHubRepository.findUniqueOrThrow({
            where: { projectId: project.id },
          })
        ).name,
      ).toBe('retried-success-name');

      // 5. Duplicate delivery ID returns deduplicated without repeating GitHub API calls or DB changes
      const callsBeforeDup = fetchFn.mock.calls.length;
      currentName = 'must-not-apply-on-dup';
      const dupRes = await sendWebhook({
        app,
        event: 'repository',
        deliveryId: retryableDeliveryId,
        payload: retryPayload,
      });
      expect(dupRes.status).toBe(200);
      expect((dupRes.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status).toBe(
        'deduplicated',
      );
      expect(fetchFn).toHaveBeenCalledTimes(callsBeforeDup);
      expect(
        (
          await prisma.projectGitHubRepository.findUniqueOrThrow({
            where: { projectId: project.id },
          })
        ).name,
      ).toBe('retried-success-name');

      // 6. Inactive (suspended / disconnected) installation preserves INSTALLATION_INACTIVE and makes 0 API calls
      await gitHubInstallationRepository.updateLifecycle(inst.id, {
        status: 'SUSPENDED',
        suspendedAt: new Date('2026-12-07T18:00:00Z'),
      });
      const callsBeforeInactive = fetchFn.mock.calls.length;
      await sendWebhook({
        app,
        event: 'installation_repositories',
        deliveryId: newDeliveryId('susp-ignore-added'),
        payload: `{"action":"added","installation":{"id":${inst.githubInstallationId.toString()},"app_id":${TEST_APP_ID}},"repositories_added":[{"id":${repoId}}]}`,
      }).expect(200);

      expect(fetchFn).toHaveBeenCalledTimes(callsBeforeInactive);
      expect(
        (
          await prisma.projectGitHubRepository.findUniqueOrThrow({
            where: { projectId: project.id },
          })
        ).syncStatus,
      ).toBe('INSTALLATION_INACTIVE');

      // 7. Locally DISCONNECTED installation preserves INSTALLATION_INACTIVE and makes 0 API calls
      await gitHubInstallationRepository.updateLifecycle(inst.id, {
        status: 'DISCONNECTED',
        disconnectedAt: new Date('2026-12-07T18:10:00Z'),
      });
      await sendWebhook({
        app,
        event: 'repository',
        deliveryId: newDeliveryId('disc-ignore-edit'),
        payload: `{"action":"edited","installation":{"id":${inst.githubInstallationId.toString()}},"repository":{"id":${repoId}}}`,
      }).expect(200);
      expect(fetchFn).toHaveBeenCalledTimes(callsBeforeInactive);
      expect(
        (
          await prisma.projectGitHubRepository.findUniqueOrThrow({
            where: { projectId: project.id },
          })
        ).syncStatus,
      ).toBe('INSTALLATION_INACTIVE');

      // 8. Invalid / overflowing BigInt IDs & missing actions fail closed with 400 INVALID_WEBHOOK_PAYLOAD
      for (const badReq of [
        {
          event: 'repository' as const,
          payload: `{"installation":{"id":${inst.githubInstallationId.toString()}},"repository":{"id":${repoId}}}`,
        },
        {
          event: 'repository' as const,
          payload: `{"action":"edited","installation":{"id":${inst.githubInstallationId.toString()}},"repository":{"id":9223372036854775808}}`,
        },
        {
          event: 'installation_repositories' as const,
          payload: `{"action":"added","installation":{"id":${inst.githubInstallationId.toString()}},"repositories_added":[{"id":0}]}`,
        },
      ]) {
        const badRes = await sendWebhook({
          app,
          event: badReq.event,
          deliveryId: newDeliveryId('bad-payload'),
          payload: badReq.payload,
        });
        expect(badRes.status).toBe(400);
        expect((badRes.body as ApiErrorResponse).error.code).toBe('INVALID_WEBHOOK_PAYLOAD');
      }
    });

    it('serializes concurrent duplicate deliveries and isolates repository events by installation', async () => {
      const owner = await registerUser('conc-dup-wh-owner');
      const projectA = await createProject(owner.accessToken, 'Isolation Project A');
      const projectB = await createProject(owner.accessToken, 'Isolation Project B');
      const instA = await seedInstallation({ userId: owner.id });
      const instB = await seedInstallation({ userId: owner.id });

      const sharedRepoId = '9007199254743401';
      let currentName = 'shared-repo-v1';
      const { app } = buildConfiguredApp(() => [{ id: sharedRepoId, name: currentName }]);

      await linkAndSelect({
        app,
        projectId: projectA.id,
        token: owner.accessToken,
        installationId: instA.githubInstallationId,
        repositoryId: sharedRepoId,
      });
      await linkAndSelect({
        app,
        projectId: projectB.id,
        token: owner.accessToken,
        installationId: instB.githubInstallationId,
        repositoryId: sharedRepoId,
      });

      // 1. Concurrent duplicate deliveries with identical deliveryId serialize cleanly (1 processed, 1 deduplicated)
      currentName = 'shared-repo-conc-v2';
      const concurrentDelivery = newDeliveryId('conc-dup');
      const editPayload = `{"action":"renamed","installation":{"id":${instA.githubInstallationId.toString()}},"repository":{"id":${sharedRepoId}}}`;
      const [res1, res2] = await Promise.all([
        sendWebhook({ app, event: 'repository', deliveryId: concurrentDelivery, payload: editPayload }),
        sendWebhook({ app, event: 'repository', deliveryId: concurrentDelivery, payload: editPayload }),
      ]);
      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      const statuses = [
        (res1.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status,
        (res2.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status,
      ].sort();
      expect(statuses).toEqual(['deduplicated', 'processed']);

      // 2. Repository deleted webhook targeting Installation A never affects Project B linked via Installation B
      await sendWebhook({
        app,
        event: 'repository',
        deliveryId: newDeliveryId('iso-del-a'),
        payload: `{"action":"deleted","installation":{"id":${instA.githubInstallationId.toString()}},"repository":{"id":${sharedRepoId}}}`,
      }).expect(200);

      expect(
        (
          await prisma.projectGitHubRepository.findUniqueOrThrow({
            where: { projectId: projectA.id },
          })
        ).syncStatus,
      ).toBe('DELETED');
      const rowB = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectB.id },
      });
      expect(rowB.syncStatus).toBe('ACTIVE');
      expect(rowB.name).toBe('shared-repo-v1');
    });
  });

  describe('Out-of-Order Events, Concurrency Races & Rollback Atomicity', () => {
    it('handles delayed removed after subsequent add and delayed metadata webhooks without restoring stale data', async () => {
      const owner = await registerUser('ooo-wh-owner');
      const project = await createProject(owner.accessToken, 'Out-of-Order Webhook Project');
      const inst = await seedInstallation({ userId: owner.id });

      const repoId = '9007199254743201';
      const liveRepos: RawRepoSpec[] = [
        {
          id: repoId,
          name: 'latest-authoritative-name',
          defaultBranch: 'main-v2',
          description: 'Newest metadata on GitHub',
        },
      ];

      const { app } = buildConfiguredApp(() => liveRepos);
      await linkAndSelect({
        app,
        projectId: project.id,
        token: owner.accessToken,
        installationId: inst.githubInstallationId,
        repositoryId: repoId,
      });

      // 1. Delayed installation_repositories.removed arrives AFTER GitHub already re-added repo -> stays ACTIVE
      const delayedRemovedRes = await sendWebhook({
        app,
        event: 'installation_repositories',
        deliveryId: newDeliveryId('ooo-removed'),
        payload: `{"action":"removed","installation":{"id":${inst.githubInstallationId.toString()},"app_id":${TEST_APP_ID}},"repositories_removed":[{"id":${repoId}}]}`,
      });
      expect(delayedRemovedRes.status).toBe(200);
      expect(
        (
          await prisma.projectGitHubRepository.findUniqueOrThrow({
            where: { projectId: project.id },
          })
        ).syncStatus,
      ).toBe('ACTIVE');

      // 2. Delayed repository.renamed carrying old payload fields reconciles against live state, never overwriting with stale payload
      await sendWebhook({
        app,
        event: 'repository',
        deliveryId: newDeliveryId('ooo-rename'),
        payload: `{"action":"renamed","installation":{"id":${inst.githubInstallationId.toString()}},"repository":{"id":${repoId},"name":"very-old-stale-name"}}`,
      }).expect(200);

      const dbAfter = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: project.id },
      });
      expect(dbAfter.name).toBe('latest-authoritative-name');
      expect(dbAfter.defaultBranch).toBe('main-v2');
      expect(dbAfter.description).toBe('Newest metadata on GitHub');
    });

    it('prevents stale in-flight webhook updates from recreating unlinked selections, overwriting replacement repos, or overwriting disconnect/suspend/uninstalled/newer-sync states, and rolls back atomically on tx error', async () => {
      const owner = await registerUser('wh-race-owner');
      const repoIdA = '9007199254743301';
      const repoIdB = '9007199254743302';

      async function runWebhookRace(
        onInFlightWebhookDiscovery: (params: {
          app: ReturnType<typeof createApp>;
          projectId: string;
          instId: bigint;
          instDbId: string;
        }) => Promise<void>,
        options?: { overrideLiveName?: string },
      ) {
        const project = await createProject(owner.accessToken, `WhRace-${crypto.randomUUID()}`);
        const inst = await seedInstallation({ userId: owner.id });
        let intercept = false;
        let injected = false;
        const appHolder: { current?: ReturnType<typeof createApp> } = {};
        let liveNameA = options?.overrideLiveName ?? 'repo-a-webhook-stale';

        const { app } = buildConfiguredApp(
          () => [
            { id: repoIdA, name: liveNameA, defaultBranch: 'main' },
            { id: repoIdB, name: 'repo-b-replacement', defaultBranch: 'main' },
          ],
          {
            onRepoDiscoveryRequest: async () => {
              if (intercept && !injected && appHolder.current) {
                injected = true;
                await onInFlightWebhookDiscovery({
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
        appHolder.current = app;

        await linkAndSelect({
          app,
          projectId: project.id,
          token: owner.accessToken,
          installationId: inst.githubInstallationId,
          repositoryId: repoIdA,
        });

        intercept = true;
        liveNameA = 'repo-a-webhook-stale';
        const whRes = await sendWebhook({
          app,
          event: 'repository',
          deliveryId: newDeliveryId('wh-race'),
          payload: `{"action":"edited","installation":{"id":${inst.githubInstallationId.toString()}},"repository":{"id":${repoIdA}}}`,
        });

        return { whRes, projectId: project.id, instId: inst.githubInstallationId, instDbId: inst.id };
      }

      // 1. Webhook vs project unlink -> stays unlinked & selection never recreated
      const unlinkRace = await runWebhookRace(async ({ app, projectId }) => {
        await request(app)
          .delete(`/api/v1/projects/${projectId}/github/installation`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .expect(200);
      });
      expect(unlinkRace.whRes.status).toBe(200);
      expect(
        await prisma.projectGitHubRepository.findUnique({ where: { projectId: unlinkRace.projectId } }),
      ).toBeNull();

      // 2. Webhook (Repo A) vs repository replacement (Repo B) -> Repo B preserved intact
      const replaceRace = await runWebhookRace(async ({ app, projectId }) => {
        await request(app)
          .put(`/api/v1/projects/${projectId}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ repositoryId: repoIdB })
          .expect(200);
      });
      expect(replaceRace.whRes.status).toBe(200);
      const repoAfterReplace = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: replaceRace.projectId },
      });
      expect(repoAfterReplace.githubRepositoryId).toBe(BigInt(repoIdB));
      expect(repoAfterReplace.name).toBe('repo-b-replacement');

      // 3. Webhook vs local disconnect -> INSTALLATION_INACTIVE preserved
      const discRace = await runWebhookRace(async ({ app, instId }) => {
        await request(app)
          .delete(`/api/v1/github/installations/${instId.toString()}`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .expect(200);
      });
      expect(discRace.whRes.status).toBe(200);
      expect(
        (
          await prisma.projectGitHubRepository.findUniqueOrThrow({
            where: { projectId: discRace.projectId },
          })
        ).syncStatus,
      ).toBe('INSTALLATION_INACTIVE');

      // 4. Webhook vs installation suspend -> INSTALLATION_INACTIVE preserved
      const suspRace = await runWebhookRace(async ({ app, instId }) => {
        await sendWebhook({
          app,
          event: 'installation',
          deliveryId: newDeliveryId('race-susp'),
          payload: `{"action":"suspend","installation":{"id":${instId.toString()},"app_id":${TEST_APP_ID},"account":{"id":9007199254741999,"login":"race-org","type":"Organization"},"suspended_at":"2026-12-07T18:30:00Z"}}`,
        }).expect(200);
      });
      expect(suspRace.whRes.status).toBe(200);
      expect(
        (
          await prisma.projectGitHubRepository.findUniqueOrThrow({
            where: { projectId: suspRace.projectId },
          })
        ).syncStatus,
      ).toBe('INSTALLATION_INACTIVE');

      // 5. Webhook vs installation deleted -> cleanup preserved, selection never recreated
      const delRace = await runWebhookRace(async ({ app, instId }) => {
        await sendWebhook({
          app,
          event: 'installation',
          deliveryId: newDeliveryId('race-del'),
          payload: `{"action":"deleted","installation":{"id":${instId.toString()},"app_id":${TEST_APP_ID},"account":{"id":9007199254741999,"login":"race-org","type":"Organization"},"suspended_at":null}}`,
        }).expect(200);
      });
      expect(delRace.whRes.status).toBe(200);
      expect(
        await prisma.projectGitHubRepository.findUnique({ where: { projectId: delRace.projectId } }),
      ).toBeNull();

      // 6. Stale webhook vs manual sync (webhook fetches snapshot before manual sync commits newer timestamp)
      const projectManual = await createProject(owner.accessToken, 'Webhook vs Manual Sync');
      const instManual = await seedInstallation({ userId: owner.id });
      let discoveryCount = 0;
      const manualAppHolder: { current?: ReturnType<typeof createApp> } = {};
      const { app: syncApp } = buildConfiguredApp(
        () => {
          // 1st call = initial select; 2nd call = webhook (older); 3rd call = manual sync (newer)
          if (discoveryCount === 2) {
            return [{ id: repoIdA, name: 'stale-webhook-snapshot', defaultBranch: 'old-branch' }];
          }
          return [{ id: repoIdA, name: 'newer-manual-sync-snapshot', defaultBranch: 'new-branch' }];
        },
        {
          onRepoDiscoveryRequest: async () => {
            discoveryCount += 1;
            if (discoveryCount === 2 && manualAppHolder.current) {
              // While webhook's discovery HTTP is in-flight, manual sync runs and commits newer metadata
              await request(manualAppHolder.current)
                .post(`/api/v1/projects/${projectManual.id}/github/repository/sync`)
                .set('Authorization', `Bearer ${owner.accessToken}`)
                .expect(200);
            }
            return undefined;
          },
        },
      );
      manualAppHolder.current = syncApp;
      await linkAndSelect({
        app: syncApp,
        projectId: projectManual.id,
        token: owner.accessToken,
        installationId: instManual.githubInstallationId,
        repositoryId: repoIdA,
      });
      await sendWebhook({
        app: syncApp,
        event: 'repository',
        deliveryId: newDeliveryId('wh-vs-manual'),
        payload: `{"action":"edited","installation":{"id":${instManual.githubInstallationId.toString()}},"repository":{"id":${repoIdA}}}`,
      }).expect(200);
      const afterManualWh = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectManual.id },
      });
      expect(afterManualWh.name).toBe('newer-manual-sync-snapshot');
      expect(afterManualWh.defaultBranch).toBe('new-branch');

      // 7. Transaction rollback consistency: repository update + colliding deliveryId rolls back cleanly
      const existingDelivery = newDeliveryId('tx-collide');
      await prisma.gitHubWebhookDelivery.create({
        data: {
          deliveryId: existingDelivery,
          event: 'repository',
          action: 'edited',
          githubInstallationId: instManual.githubInstallationId,
          outcome: 'PROCESSED',
        },
      });
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.projectGitHubRepository.update({
            where: { projectId: projectManual.id },
            data: { name: 'uncommitted-rollback-name', syncStatus: 'DELETED' },
          });
          await tx.gitHubWebhookDelivery.create({
            data: {
              deliveryId: existingDelivery,
              event: 'repository',
              action: 'deleted',
              githubInstallationId: instManual.githubInstallationId,
              outcome: 'PROCESSED',
            },
          });
        }),
      ).rejects.toThrow();

      const afterRollback = await prisma.projectGitHubRepository.findUniqueOrThrow({
        where: { projectId: projectManual.id },
      });
      expect(afterRollback.name).toBe('newer-manual-sync-snapshot');
      expect(afterRollback.syncStatus).toBe('ACTIVE');

      // 8. Same-millisecond manual sync vs webhook tie is broken monotonically without stale overwrite
      const frozenNowMs = Date.now() + 10_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(frozenNowMs);
      try {
        let sameMsStep = 0;
        const sameMsAppHolder: { current?: ReturnType<typeof createApp> } = {};
        const { app: sameMsApp } = buildConfiguredApp(
          () => {
            if (sameMsStep === 1) {
              return [{ id: repoIdA, name: 'same-ms-stale-webhook', defaultBranch: 'stale' }];
            }
            return [{ id: repoIdA, name: 'same-ms-newer-manual', defaultBranch: 'fresh' }];
          },
          {
            onRepoDiscoveryRequest: async () => {
              sameMsStep += 1;
              if (sameMsStep === 1 && sameMsAppHolder.current) {
                await request(sameMsAppHolder.current)
                  .post(`/api/v1/projects/${projectManual.id}/github/repository/sync`)
                  .set('Authorization', `Bearer ${owner.accessToken}`)
                  .expect(200);
              }
              return undefined;
            },
          },
        );
        sameMsAppHolder.current = sameMsApp;

        await sendWebhook({
          app: sameMsApp,
          event: 'repository',
          deliveryId: newDeliveryId('same-ms-tie'),
          payload: `{"action":"edited","installation":{"id":${instManual.githubInstallationId.toString()}},"repository":{"id":${repoIdA}}}`,
        }).expect(200);

        const afterSameMs = await prisma.projectGitHubRepository.findUniqueOrThrow({
          where: { projectId: projectManual.id },
        });
        expect(afterSameMs.name).toBe('same-ms-newer-manual');
        expect(afterSameMs.defaultBranch).toBe('fresh');
      } finally {
        nowSpy.mockRestore();
      }
    });
  });
});

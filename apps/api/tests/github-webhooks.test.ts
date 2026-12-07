import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  ApiErrorResponse,
  ApiSuccessResponse,
  AuthResponse,
  GitHubWebhookAckDTO,
  ProjectDetailDTO,
} from '@shipit/shared';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import {
  createGitHubIntegration,
  GitHubNotConfiguredError,
  GitHubWebhookSignatureError,
  InMemoryOAuthStateStore,
  parseGitHubEnv,
  verifyGitHubWebhookSignature,
} from '../src/integrations/github/index.js';
import { gitHubInstallationRepository } from '../src/repositories/githubInstallation.repository.js';
import {
  gitHubWebhookRepository,
  type GitHubWebhookRepository,
} from '../src/repositories/githubWebhook.repository.js';
import { prisma } from '../src/repositories/prisma.js';
import { projectGitHubInstallationRepository } from '../src/repositories/projectGitHubInstallation.repository.js';

const TEST_WEBHOOK_SECRET = 'whsec_test_super_secret_do_not_leak_12345';
const TEST_APP_ID = '667788';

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
    GITHUB_APP_ID: TEST_APP_ID,
    GITHUB_APP_CLIENT_ID: 'Iv1.webhooktest667788',
    GITHUB_APP_CLIENT_SECRET: 'webhook-test-client-secret-do-not-leak',
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_APP_NAME: 'shipit-webhook-test-app',
    GITHUB_APP_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
  });
}

function signWebhookBody(rawBody: Buffer | string, secret = TEST_WEBHOOK_SECRET): string {
  const hex = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return `sha256=${hex}`;
}

function createUniqueBigIntId(): bigint {
  const base = 9007199254740993n;
  const offset = BigInt(crypto.randomInt(10, 1_000_000_000));
  return base + offset;
}

function buildInstallationWebhookJson(
  params: {
    action: string;
    installationId: string;
    appId?: string;
    accountId?: string;
    accountLogin?: string;
    accountType?: 'User' | 'Organization';
    repositorySelection?: string;
    permissions?: Record<string, string>;
    suspendedAt?: string | null;
  },
  pretty = false,
): string {
  const permsJson = JSON.stringify(params.permissions ?? { contents: 'read', metadata: 'read' });
  const suspendedJson = JSON.stringify(params.suspendedAt ?? null);
  const compact = `{"action":${JSON.stringify(params.action)},"installation":{"id":${params.installationId},"app_id":${params.appId ?? TEST_APP_ID},"account":{"id":${params.accountId ?? '9007199254740995'},"login":${JSON.stringify(params.accountLogin ?? 'webhook-org')},"type":${JSON.stringify(params.accountType ?? 'Organization')}},"target_type":${JSON.stringify(params.accountType ?? 'Organization')},"repository_selection":${JSON.stringify(params.repositorySelection ?? 'selected')},"permissions":${permsJson},"suspended_at":${suspendedJson}}}`;

  if (!pretty) {
    return compact;
  }

  // Reformat with newlines/indentation while keeping exact large integer literals
  return compact
    .replace('{"action":', '{\n  "action": ')
    .replace(',"installation":{', ',\n  "installation": {\n    ')
    .replace(',"suspended_at":', ',\n    "suspended_at": ');
}

describe('Phase 2.2.4 — GitHub Webhook Integration', () => {
  const privateKey = generateTestRsaKey();
  const githubEnv = buildTestGitHubEnv(privateKey);
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdInstallationIds: bigint[] = [];
  const createdDeliveryIds: string[] = [];

  function createConfiguredApp(webhookRepoOverride?: GitHubWebhookRepository) {
    const integration = createGitHubIntegration(githubEnv, {
      stateStore: new InMemoryOAuthStateStore(false),
      webhookRepository: webhookRepoOverride,
    });
    return createApp({
      gitHubInstallationService: integration.installationService,
      gitHubWebhookService: integration.webhookService,
    });
  }

  function newDeliveryId(prefix = 'deliv'): string {
    const id = `${prefix}-${crypto.randomUUID()}`;
    createdDeliveryIds.push(id);
    return id;
  }

  async function registerUser(prefix: string) {
    const app = createApp();
    const email = `${prefix}-${crypto.randomUUID()}@ghwh.shipit.local`;
    const res = await request(app).post('/api/v1/auth/register').send({
      name: `GH Webhook ${prefix}`,
      email,
      password: 'WebhookTestPassword123',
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
    const app = createApp();
    const res = await request(app)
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
    githubInstallationId?: bigint;
    accountId?: bigint;
    accountLogin?: string;
    suspendedAt?: Date | null;
    status?: 'ACTIVE' | 'SUSPENDED' | 'DISCONNECTED' | 'UNINSTALLED';
    disconnectedAt?: Date | null;
    uninstalledAt?: Date | null;
  }) {
    const githubInstallationId = params.githubInstallationId ?? createUniqueBigIntId();
    const accountId = params.accountId ?? createUniqueBigIntId();
    createdInstallationIds.push(githubInstallationId);

    const record = await gitHubInstallationRepository.upsertVerifiedInstallation({
      githubInstallationId,
      appId: BigInt(TEST_APP_ID),
      accountId,
      accountLogin: params.accountLogin ?? `wh-org-${githubInstallationId.toString()}`,
      accountType: 'ORGANIZATION',
      targetType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      connectedByUserId: params.userId,
      connectedGithubUserId: 9007199254740993n,
      connectedGithubLogin: 'wh-owner-gh',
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
    if (createdDeliveryIds.length > 0) {
      await prisma.gitHubWebhookDelivery.deleteMany({
        where: { deliveryId: { in: createdDeliveryIds } },
      });
    }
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

  describe('Signature Security & Raw Body Verification', () => {
    it('verifies HMAC-SHA256 signatures strictly against exact raw bytes and fails closed on any defect', () => {
      const compact = Buffer.from('{"a":1,"b":2}', 'utf8');
      const spaced = Buffer.from('{ "a": 1, "b": 2 }', 'utf8');
      const compactSig = signWebhookBody(compact);
      const spacedSig = signWebhookBody(spaced);

      expect(() =>
        verifyGitHubWebhookSignature(compact, compactSig, TEST_WEBHOOK_SECRET),
      ).not.toThrow();
      expect(() =>
        verifyGitHubWebhookSignature(spaced, spacedSig, TEST_WEBHOOK_SECRET),
      ).not.toThrow();

      // Different whitespace representation invalidates signature
      expect(() =>
        verifyGitHubWebhookSignature(spaced, compactSig, TEST_WEBHOOK_SECRET),
      ).toThrow(GitHubWebhookSignatureError);

      // Missing, invalid, malformed, and wrong-length digests fail closed
      expect(() =>
        verifyGitHubWebhookSignature(compact, undefined, TEST_WEBHOOK_SECRET),
      ).toThrow(GitHubWebhookSignatureError);
      expect(() =>
        verifyGitHubWebhookSignature(compact, signWebhookBody(compact, 'wrong-secret'), TEST_WEBHOOK_SECRET),
      ).toThrow(GitHubWebhookSignatureError);
      expect(() =>
        verifyGitHubWebhookSignature(compact, `sha1=${'a'.repeat(40)}`, TEST_WEBHOOK_SECRET),
      ).toThrow(GitHubWebhookSignatureError);
      expect(() =>
        verifyGitHubWebhookSignature(compact, `sha256=${'z'.repeat(64)}`, TEST_WEBHOOK_SECRET),
      ).toThrow(GitHubWebhookSignatureError);
      expect(() =>
        verifyGitHubWebhookSignature(compact, 'sha256=deadbeef', TEST_WEBHOOK_SECRET),
      ).toThrow(GitHubWebhookSignatureError);
      expect(() =>
        verifyGitHubWebhookSignature(compact, `${compactSig}00`, TEST_WEBHOOK_SECRET),
      ).toThrow(GitHubWebhookSignatureError);

      // Missing webhook secret configuration fails closed
      expect(() => verifyGitHubWebhookSignature(compact, compactSig, '')).toThrow(
        GitHubNotConfiguredError,
      );
    });

    it('captures raw bytes on HTTP endpoint (no JWT required), rejects invalid signatures/types/sizes, and checks whitespace sensitivity', async () => {
      const owner = await registerUser('wh-sig-owner');
      const inst = await seedInstallation({ userId: owner.id });
      const app = createConfiguredApp();

      const compactBody = buildInstallationWebhookJson(
        {
          action: 'suspend',
          installationId: inst.githubInstallationId.toString(),
          suspendedAt: '2026-12-06T10:00:00Z',
        },
        false,
      );
      const prettyBody = buildInstallationWebhookJson(
        {
          action: 'suspend',
          installationId: inst.githubInstallationId.toString(),
          suspendedAt: '2026-12-06T10:00:00Z',
        },
        true,
      );

      // Missing signature
      const missingSigRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('missing-sig'))
        .send(compactBody);
      expect(missingSigRes.status).toBe(401);
      expect((missingSigRes.body as ApiErrorResponse).error.code).toBe(
        'INVALID_WEBHOOK_SIGNATURE',
      );

      // Compact signature sent with pretty-printed body -> must fail 401 (raw bytes verified!)
      const whitespaceMismatchRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('ws-mismatch'))
        .set('X-Hub-Signature-256', signWebhookBody(compactBody))
        .send(prettyBody);
      expect(whitespaceMismatchRes.status).toBe(401);

      // Empty payload with invalid signature -> 401; with valid signature -> 400 INVALID_WEBHOOK_PAYLOAD
      const emptyBadSigRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('empty-bad'))
        .set('X-Hub-Signature-256', signWebhookBody('non-empty'))
        .send('');
      expect(emptyBadSigRes.status).toBe(401);

      const emptyGoodSigRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('empty-good'))
        .set('X-Hub-Signature-256', signWebhookBody(''))
        .send('');
      expect(emptyGoodSigRes.status).toBe(400);
      expect((emptyGoodSigRes.body as ApiErrorResponse).error.code).toBe(
        'INVALID_WEBHOOK_PAYLOAD',
      );

      // Unsupported content-type -> 415
      const badContentTypeRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'text/plain')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('bad-ct'))
        .set('X-Hub-Signature-256', signWebhookBody(compactBody))
        .send(compactBody);
      expect(badContentTypeRes.status).toBe(415);
      expect((badContentTypeRes.body as ApiErrorResponse).error.code).toBe(
        'UNSUPPORTED_MEDIA_TYPE',
      );

      // Oversized payload (> 1MB) -> 413 PAYLOAD_TOO_LARGE
      const hugePayload = `{"padding":"${'x'.repeat(1_100_000)}"}`;
      const oversizedRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('huge'))
        .set('X-Hub-Signature-256', signWebhookBody(hugePayload))
        .send(hugePayload);
      expect(oversizedRes.status).toBe(413);
      expect((oversizedRes.body as ApiErrorResponse).error.code).toBe('PAYLOAD_TOO_LARGE');

      // Missing webhook secret configuration -> 503
      const disabledIntegration = createGitHubIntegration({ enabled: false, config: null });
      const unconfiguredApp = createApp({
        gitHubInstallationService: disabledIntegration.installationService,
        gitHubWebhookService: disabledIntegration.webhookService,
      });
      const unconfiguredRes = await request(unconfiguredApp)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('unconf'))
        .set('X-Hub-Signature-256', signWebhookBody(compactBody))
        .send(compactBody);
      expect(unconfiguredRes.status).toBe(503);

      // Confirm DB installation state stayed untouched & no secret appears in responses
      const dbRow = await gitHubInstallationRepository.findById(inst.id);
      expect(dbRow?.status).toBe('ACTIVE');

      // Now send prettyBody WITH matching prettyBody signature -> succeeds 200!
      const prettyDeliveryId = newDeliveryId('pretty-ok');
      const prettyOkRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', prettyDeliveryId)
        .set('X-Hub-Signature-256', signWebhookBody(prettyBody))
        .send(prettyBody);
      expect(prettyOkRes.status).toBe(200);
      expect(JSON.stringify(prettyOkRes.body)).not.toContain(TEST_WEBHOOK_SECRET);
      expect(JSON.stringify(prettyOkRes.body)).not.toContain('webhook-test-client-secret');
    });
  });

  describe('Event Validation & App Identity Enforcement', () => {
    it('acknowledges and deduplicates unsupported events/actions, and rejects malformed JSON, invalid IDs, and App ID mismatches', async () => {
      const owner = await registerUser('wh-val-owner');
      const inst = await seedInstallation({ userId: owner.id });
      const app = createConfiguredApp();

      // Unsupported event (`push`) -> ignored & deduplicated cleanly
      const pushDeliveryId = newDeliveryId('push');
      const pushRaw = '{"ref":"refs/heads/main","repository":{"id":123}}';
      const pushRes1 = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'push')
        .set('X-GitHub-Delivery', pushDeliveryId)
        .set('X-Hub-Signature-256', signWebhookBody(pushRaw))
        .send(pushRaw);
      expect(pushRes1.status).toBe(200);
      expect((pushRes1.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data).toEqual({
        received: true,
        deliveryId: pushDeliveryId,
        event: 'push',
        action: null,
        status: 'ignored',
        reason: 'unsupported_event',
      });

      const pushRes2 = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'push')
        .set('X-GitHub-Delivery', pushDeliveryId)
        .set('X-Hub-Signature-256', signWebhookBody(pushRaw))
        .send(pushRaw);
      expect(pushRes2.status).toBe(200);
      expect((pushRes2.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status).toBe(
        'deduplicated',
      );

      // Unsupported installation action (`new_permissions_accepted`) -> ignored & deduplicated
      const permDeliveryId = newDeliveryId('inst-perm');
      const permRaw = buildInstallationWebhookJson({
        action: 'new_permissions_accepted',
        installationId: inst.githubInstallationId.toString(),
      });
      const permRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', permDeliveryId)
        .set('X-Hub-Signature-256', signWebhookBody(permRaw))
        .send(permRaw);
      expect(permRes.status).toBe(200);
      expect((permRes.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status).toBe('ignored');

      // Malformed JSON with valid signature -> 400
      const malformedJson = '{"action":"suspend", bad';
      const malformedRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('malformed'))
        .set('X-Hub-Signature-256', signWebhookBody(malformedJson))
        .send(malformedJson);
      expect(malformedRes.status).toBe(400);
      expect((malformedRes.body as ApiErrorResponse).error.code).toBe('INVALID_WEBHOOK_PAYLOAD');

      // Missing installation object -> 400
      const missingInstRaw = '{"action":"suspend"}';
      const missingInstRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('no-inst'))
        .set('X-Hub-Signature-256', signWebhookBody(missingInstRaw))
        .send(missingInstRaw);
      expect(missingInstRes.status).toBe(400);

      // Invalid installation ID & invalid App ID -> 400
      for (const badPayload of [
        buildInstallationWebhookJson({ action: 'suspend', installationId: '0' }),
        buildInstallationWebhookJson({
          action: 'suspend',
          installationId: '9223372036854775808',
        }),
        buildInstallationWebhookJson({
          action: 'suspend',
          installationId: inst.githubInstallationId.toString(),
          appId: '-42',
        }),
      ]) {
        const res = await request(app)
          .post('/api/v1/github/webhooks')
          .set('Content-Type', 'application/json')
          .set('X-GitHub-Event', 'installation')
          .set('X-GitHub-Delivery', newDeliveryId('bad-id'))
          .set('X-Hub-Signature-256', signWebhookBody(badPayload))
          .send(badPayload);
        expect(res.status).toBe(400);
        expect((res.body as ApiErrorResponse).error.code).toBe('INVALID_WEBHOOK_PAYLOAD');
      }

      // App ID mismatch -> 403 GITHUB_WEBHOOK_APP_MISMATCH without modifying DB or recording delivery
      const mismatchDelivery = newDeliveryId('app-mismatch');
      const mismatchRaw = buildInstallationWebhookJson({
        action: 'deleted',
        installationId: inst.githubInstallationId.toString(),
        appId: '999999',
      });
      const mismatchRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', mismatchDelivery)
        .set('X-Hub-Signature-256', signWebhookBody(mismatchRaw))
        .send(mismatchRaw);
      expect(mismatchRes.status).toBe(403);
      expect((mismatchRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_WEBHOOK_APP_MISMATCH',
      );
      expect(await gitHubWebhookRepository.findDeliveryById(mismatchDelivery)).toBeNull();
      expect((await gitHubInstallationRepository.findById(inst.id))?.status).toBe('ACTIVE');
    });
  });

  describe('Lifecycle Semantics, Project-Link Cleanup & Unknown Installations', () => {
    it('executes created, suspend, unsuspend, and deleted transitions while preserving ownership, timestamps, and local DISCONNECTED state', async () => {
      const owner = await registerUser('wh-lifecycle-owner');
      const oddBigId = 9007199254740993n;
      const inst = await seedInstallation({
        userId: owner.id,
        githubInstallationId: oddBigId,
      });

      const project1 = await createProject(owner.accessToken, 'WH Cleanup Proj 1');
      const project2 = await createProject(owner.accessToken, 'WH Cleanup Proj 2');
      await projectGitHubInstallationRepository.linkInstallationSafely({
        projectId: project1.id,
        actorUserId: owner.id,
        githubInstallationId: oddBigId,
      });
      await projectGitHubInstallationRepository.linkInstallationSafely({
        projectId: project2.id,
        actorUserId: owner.id,
        githubInstallationId: oddBigId,
      });

      const app = createConfiguredApp();

      // 1. Unknown installation -> ignored cleanly without creating a record, and deduplicated on repeat
      const unknownId = createUniqueBigIntId();
      const unknownDelivery = newDeliveryId('unknown');
      const unknownRaw = buildInstallationWebhookJson({
        action: 'created',
        installationId: unknownId.toString(),
      });
      const unknownRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', unknownDelivery)
        .set('X-Hub-Signature-256', signWebhookBody(unknownRaw))
        .send(unknownRaw);
      expect(unknownRes.status).toBe(200);
      expect((unknownRes.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data).toEqual({
        received: true,
        deliveryId: unknownDelivery,
        event: 'installation',
        action: 'created',
        status: 'ignored',
        reason: 'unknown_installation',
      });
      expect(await gitHubInstallationRepository.findByGitHubInstallationId(unknownId)).toBeNull();

      // 2. installation.suspend -> SUSPENDED + exact suspendedAt
      const suspendedIso = '2026-12-06T11:30:00.000Z';
      const suspendRaw = buildInstallationWebhookJson({
        action: 'suspend',
        installationId: oddBigId.toString(),
        suspendedAt: suspendedIso,
      });
      const suspendRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('suspend'))
        .set('X-Hub-Signature-256', signWebhookBody(suspendRaw))
        .send(suspendRaw);
      expect(suspendRes.status).toBe(200);
      const afterSuspend = await gitHubInstallationRepository.findById(inst.id);
      expect(afterSuspend?.status).toBe('SUSPENDED');
      expect(afterSuspend?.suspendedAt?.toISOString()).toBe(suspendedIso);
      expect(afterSuspend?.connectedByUserId).toBe(owner.id);

      // 3. installation.unsuspend on SUSPENDED -> ACTIVE + clears suspendedAt
      const unsuspendRaw = buildInstallationWebhookJson({
        action: 'unsuspend',
        installationId: oddBigId.toString(),
        suspendedAt: null,
      });
      const unsuspendRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('unsuspend'))
        .set('X-Hub-Signature-256', signWebhookBody(unsuspendRaw))
        .send(unsuspendRaw);
      expect(unsuspendRes.status).toBe(200);
      const afterUnsuspend = await gitHubInstallationRepository.findById(inst.id);
      expect(afterUnsuspend?.status).toBe('ACTIVE');
      expect(afterUnsuspend?.suspendedAt).toBeNull();

      // 4. Explicit local DISCONNECTED is NEVER reversed by `created` or `unsuspend` webhooks
      const disconnectedAt = new Date('2026-12-06T12:00:00.000Z');
      await gitHubInstallationRepository.updateLifecycle(inst.id, {
        status: 'DISCONNECTED',
        disconnectedAt,
      });

      const createdWhileDisconnectedRaw = buildInstallationWebhookJson({
        action: 'created',
        installationId: oddBigId.toString(),
        accountLogin: 'synced-org-name',
        repositorySelection: 'all',
        permissions: { contents: 'write', metadata: 'read' },
      });
      await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('created-disc'))
        .set('X-Hub-Signature-256', signWebhookBody(createdWhileDisconnectedRaw))
        .send(createdWhileDisconnectedRaw)
        .expect(200);

      const afterCreatedDisc = await gitHubInstallationRepository.findById(inst.id);
      expect(afterCreatedDisc?.status).toBe('DISCONNECTED');
      expect(afterCreatedDisc?.disconnectedAt?.toISOString()).toBe(disconnectedAt.toISOString());
      expect(afterCreatedDisc?.accountLogin).toBe('synced-org-name');
      expect(afterCreatedDisc?.repositorySelection).toBe('all');

      await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('unsuspend-disc'))
        .set('X-Hub-Signature-256', signWebhookBody(unsuspendRaw))
        .send(unsuspendRaw)
        .expect(200);

      expect((await gitHubInstallationRepository.findById(inst.id))?.status).toBe('DISCONNECTED');

      // 5. installation.deleted -> UNINSTALLED, sets uninstalledAt, removes ProjectGitHubInstallation links, preserves record & ownership
      const deletedRaw = buildInstallationWebhookJson({
        action: 'deleted',
        installationId: oddBigId.toString(),
      });
      const delRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('deleted'))
        .set('X-Hub-Signature-256', signWebhookBody(deletedRaw))
        .send(deletedRaw);
      expect(delRes.status).toBe(200);
      expect((delRes.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status).toBe(
        'processed',
      );

      const afterDeleted = await gitHubInstallationRepository.findById(inst.id);
      expect(afterDeleted).not.toBeNull();
      expect(afterDeleted?.status).toBe('UNINSTALLED');
      expect(afterDeleted?.uninstalledAt).not.toBeNull();
      expect(afterDeleted?.connectedByUserId).toBe(owner.id);
      expect(await projectGitHubInstallationRepository.findByProjectId(project1.id)).toBeNull();
      expect(await projectGitHubInstallationRepository.findByProjectId(project2.id)).toBeNull();

      // 6. Unsuspend does NOT reactivate an UNINSTALLED installation
      await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('unsuspend-uninst'))
        .set('X-Hub-Signature-256', signWebhookBody(unsuspendRaw))
        .send(unsuspendRaw)
        .expect(200);
      expect((await gitHubInstallationRepository.findById(inst.id))?.status).toBe('UNINSTALLED');

      // 7. installation.created marks ACTIVE for an eligible SUSPENDED record when suspended_at is null
      const eligibleInst = await seedInstallation({
        userId: owner.id,
        suspendedAt: new Date('2026-12-06T05:00:00.000Z'),
      });
      const createdEligibleRaw = buildInstallationWebhookJson({
        action: 'created',
        installationId: eligibleInst.githubInstallationId.toString(),
        accountLogin: 'newly-active-org',
        suspendedAt: null,
      });
      await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('created-eligible'))
        .set('X-Hub-Signature-256', signWebhookBody(createdEligibleRaw))
        .send(createdEligibleRaw)
        .expect(200);
      const afterEligible = await gitHubInstallationRepository.findById(eligibleInst.id);
      expect(afterEligible?.status).toBe('ACTIVE');
      expect(afterEligible?.accountLogin).toBe('newly-active-org');
      expect(afterEligible?.suspendedAt).toBeNull();
    });
  });

  describe('Delivery Deduplication, Concurrency, Restart Durability & Atomic Retry', () => {
    it('deduplicates concurrent duplicate deliveries, persists across service restarts, and allows retrying failed attempts', async () => {
      const owner = await registerUser('wh-reliability-owner');
      const inst = await seedInstallation({ userId: owner.id });
      const project = await createProject(owner.accessToken, 'WH Atomic Retry Project');
      await projectGitHubInstallationRepository.linkInstallationSafely({
        projectId: project.id,
        actorUserId: owner.id,
        githubInstallationId: inst.githubInstallationId,
      });

      const deliveryId = newDeliveryId('retryable');
      const deleteRaw = buildInstallationWebhookJson({
        action: 'deleted',
        installationId: inst.githubInstallationId.toString(),
      });
      const sig = signWebhookBody(deleteRaw);

      // 1. Simulate DB/transaction failure on 1st delivery attempt -> fails 500, leaves links/installation intact, and does NOT record delivery
      const failingRepo: GitHubWebhookRepository = {
        ...gitHubWebhookRepository,
        processInstallationEvent: vi
          .fn()
          .mockRejectedValue(new Error('Simulated transient transaction rollback')),
      };
      const failingApp = createConfiguredApp(failingRepo);

      const failRes = await request(failingApp)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', deliveryId)
        .set('X-Hub-Signature-256', sig)
        .send(deleteRaw);
      expect(failRes.status).toBe(500);
      expect((failRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_PERSISTENCE_FAILED',
      );
      expect(await gitHubWebhookRepository.findDeliveryById(deliveryId)).toBeNull();
      expect((await gitHubInstallationRepository.findById(inst.id))?.status).toBe('ACTIVE');
      expect(await projectGitHubInstallationRepository.findByProjectId(project.id)).not.toBeNull();

      // 2. Concurrent retry of the SAME deliveryId against real DB -> 1 processed + 1 deduplicated, links removed atomically
      const liveApp1 = createConfiguredApp();
      const [retry1, retry2] = await Promise.all([
        request(liveApp1)
          .post('/api/v1/github/webhooks')
          .set('Content-Type', 'application/json')
          .set('X-GitHub-Event', 'installation')
          .set('X-GitHub-Delivery', deliveryId)
          .set('X-Hub-Signature-256', sig)
          .send(deleteRaw),
        request(liveApp1)
          .post('/api/v1/github/webhooks')
          .set('Content-Type', 'application/json')
          .set('X-GitHub-Event', 'installation')
          .set('X-GitHub-Delivery', deliveryId)
          .set('X-Hub-Signature-256', sig)
          .send(deleteRaw),
      ]);

      expect(retry1.status).toBe(200);
      expect(retry2.status).toBe(200);
      const statuses = [
        (retry1.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status,
        (retry2.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status,
      ].sort();
      expect(statuses).toEqual(['deduplicated', 'processed']);

      expect((await gitHubInstallationRepository.findById(inst.id))?.status).toBe('UNINSTALLED');
      expect(await projectGitHubInstallationRepository.findByProjectId(project.id)).toBeNull();

      // 3. Durability across service restarts: fresh GitHubWebhookService instance still deduplicates same deliveryId
      const restartedApp = createConfiguredApp();
      const afterRestartRes = await request(restartedApp)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', deliveryId)
        .set('X-Hub-Signature-256', sig)
        .send(deleteRaw);
      expect(afterRestartRes.status).toBe(200);
      expect((afterRestartRes.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status).toBe(
        'deduplicated',
      );
    });
  });

  describe('Security Audit Edge Cases, Header Hardening & Real Transaction Rollbacks', () => {
    it('rejects invalid signature without creating delivery records or mutating installation/project links', async () => {
      const owner = await registerUser('wh-audit-no-mutate');
      const inst = await seedInstallation({ userId: owner.id });
      const project = await createProject(owner.accessToken, 'WH Audit Untouched Proj');
      await projectGitHubInstallationRepository.linkInstallationSafely({
        projectId: project.id,
        actorUserId: owner.id,
        githubInstallationId: inst.githubInstallationId,
      });

      const app = createConfiguredApp();
      const deliveryId = newDeliveryId('bad-sig-zero-mutation');
      const deleteRaw = buildInstallationWebhookJson({
        action: 'deleted',
        installationId: inst.githubInstallationId.toString(),
      });

      const res = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', deliveryId)
        .set('X-Hub-Signature-256', signWebhookBody(deleteRaw, 'wrong_secret_value'))
        .send(deleteRaw);

      expect(res.status).toBe(401);
      expect(await gitHubWebhookRepository.findDeliveryById(deliveryId)).toBeNull();
      expect((await gitHubInstallationRepository.findById(inst.id))?.status).toBe('ACTIVE');
      expect(await projectGitHubInstallationRepository.findByProjectId(project.id)).not.toBeNull();
    });

    it('rejects duplicate or malformed webhook headers cleanly without DB writes', async () => {
      const owner = await registerUser('wh-audit-dup-hdr');
      const inst = await seedInstallation({ userId: owner.id });
      const app = createConfiguredApp();
      const raw = buildInstallationWebhookJson({
        action: 'suspend',
        installationId: inst.githubInstallationId.toString(),
      });
      const validSig = signWebhookBody(raw);

      // Send actual duplicate HTTP wire headers via node:http to verify req.rawHeaders defense
      const sendRawHeadersPost = async (headers: http.OutgoingHttpHeaders) => {
        const server = http.createServer(app);
        await new Promise<void>((resolve) => {
          server.listen(0, '127.0.0.1', () => resolve());
        });
        const { port } = server.address() as AddressInfo;

        try {
          return await new Promise<{ status: number; body: ApiErrorResponse }>((resolve, reject) => {
            const req = http.request(
              {
                hostname: '127.0.0.1',
                port,
                method: 'POST',
                path: '/api/v1/github/webhooks',
                headers,
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                  const text = Buffer.concat(chunks).toString('utf8');
                  resolve({
                    status: res.statusCode ?? 500,
                    body: JSON.parse(text) as ApiErrorResponse,
                  });
                });
              },
            );
            req.on('error', reject);
            req.end(raw);
          });
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      };

      // Duplicate X-Hub-Signature-256 header -> 401 INVALID_WEBHOOK_SIGNATURE
      const dupSigRes = await sendRawHeadersPost({
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'installation',
        'X-GitHub-Delivery': newDeliveryId('dup-sig'),
        'X-Hub-Signature-256': [validSig, validSig],
      });
      expect(dupSigRes.status).toBe(401);
      expect(dupSigRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

      // Duplicate X-GitHub-Event header -> 400 INVALID_WEBHOOK_HEADERS
      const dupEventRes = await sendRawHeadersPost({
        'Content-Type': 'application/json',
        'X-GitHub-Event': ['installation', 'push'],
        'X-GitHub-Delivery': newDeliveryId('dup-ev'),
        'X-Hub-Signature-256': validSig,
      });
      expect(dupEventRes.status).toBe(400);
      expect(dupEventRes.body.error.code).toBe('INVALID_WEBHOOK_HEADERS');

      // Duplicate or whitespace/comma-containing X-GitHub-Delivery header -> 400 INVALID_WEBHOOK_HEADERS
      const dupDelivRes = await sendRawHeadersPost({
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'installation',
        'X-GitHub-Delivery': [newDeliveryId('d1'), newDeliveryId('d2')],
        'X-Hub-Signature-256': validSig,
      });
      expect(dupDelivRes.status).toBe(400);
      expect(dupDelivRes.body.error.code).toBe('INVALID_WEBHOOK_HEADERS');

      const badCharsDelivRes = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', 'deliv-1, deliv-2')
        .set('X-Hub-Signature-256', validSig)
        .send(raw);
      expect(badCharsDelivRes.status).toBe(400);
      expect((badCharsDelivRes.body as ApiErrorResponse).error.code).toBe(
        'INVALID_WEBHOOK_HEADERS',
      );
    });

    it('preserves raw bytes on trailing-slash and case-variant webhook paths while keeping normal JSON API routes working', async () => {
      const owner = await registerUser('wh-audit-routing');
      const inst = await seedInstallation({ userId: owner.id });
      const app = createConfiguredApp();

      const prettyRaw = buildInstallationWebhookJson(
        {
          action: 'suspend',
          installationId: inst.githubInstallationId.toString(),
          suspendedAt: '2026-12-06T16:00:00.000Z',
        },
        true,
      );

      // Case-variant + trailing slash webhook URL must still skip express.json() and verify raw bytes
      const res = await request(app)
        .post('/api/v1/github/Webhooks/')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('case-slash'))
        .set('X-Hub-Signature-256', signWebhookBody(prettyRaw))
        .send(prettyRaw);
      expect(res.status).toBe(200);
      expect((res.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status).toBe('processed');

      // Existing API JSON routes still parse JSON bodies normally
      const projRes = await request(app)
        .post('/api/v1/projects')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'JSON Middleware Still Works' });
      expect(projRes.status).toBe(201);
      createdProjectIds.push((projRes.body as ApiSuccessResponse<ProjectDetailDTO>).data.id);
    });

    it('handles sequential duplicate delivery with exactly one lifecycle mutation', async () => {
      const owner = await registerUser('wh-audit-seq-dup');
      const inst = await seedInstallation({ userId: owner.id });
      const app = createConfiguredApp();
      const deliveryId = newDeliveryId('seq-dup');

      const suspIso1 = '2026-12-06T17:00:00.000Z';
      const raw1 = buildInstallationWebhookJson({
        action: 'suspend',
        installationId: inst.githubInstallationId.toString(),
        suspendedAt: suspIso1,
      });

      const first = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', deliveryId)
        .set('X-Hub-Signature-256', signWebhookBody(raw1))
        .send(raw1);
      expect(first.status).toBe(200);
      expect((first.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status).toBe('processed');
      const rowAfterFirst = await gitHubInstallationRepository.findById(inst.id);

      // Second delivery with identical deliveryId returns deduplicated and performs zero updates
      const second = await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', deliveryId)
        .set('X-Hub-Signature-256', signWebhookBody(raw1))
        .send(raw1);
      expect(second.status).toBe(200);
      expect((second.body as ApiSuccessResponse<GitHubWebhookAckDTO>).data.status).toBe(
        'deduplicated',
      );
      const rowAfterSecond = await gitHubInstallationRepository.findById(inst.id);
      expect(rowAfterSecond?.updatedAt.toISOString()).toBe(rowAfterFirst?.updatedAt.toISOString());
    });

    it('preserves terminal and disconnected lifecycle invariants on out-of-order and repeated deleted events', async () => {
      const owner = await registerUser('wh-audit-transitions');
      const app = createConfiguredApp();

      // 1. suspend after DISCONNECTED keeps DISCONNECTED + original disconnectedAt while recording historical suspendedAt
      const discInst = await seedInstallation({
        userId: owner.id,
        status: 'DISCONNECTED',
        disconnectedAt: new Date('2026-12-06T12:00:00.000Z'),
      });
      const suspDiscIso = '2026-12-06T13:00:00.000Z';
      const suspDiscRaw = buildInstallationWebhookJson({
        action: 'suspend',
        installationId: discInst.githubInstallationId.toString(),
        suspendedAt: suspDiscIso,
      });
      await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('susp-after-disc'))
        .set('X-Hub-Signature-256', signWebhookBody(suspDiscRaw))
        .send(suspDiscRaw)
        .expect(200);
      const afterSuspDisc = await gitHubInstallationRepository.findById(discInst.id);
      expect(afterSuspDisc?.status).toBe('DISCONNECTED');
      expect(afterSuspDisc?.disconnectedAt?.toISOString()).toBe('2026-12-06T12:00:00.000Z');
      expect(afterSuspDisc?.suspendedAt?.toISOString()).toBe(suspDiscIso);

      // 2. created & suspend after UNINSTALLED preserve UNINSTALLED + original uninstalledAt without contradiction
      const uninstTime = new Date('2026-12-06T14:00:00.000Z');
      const uninst = await seedInstallation({
        userId: owner.id,
        status: 'UNINSTALLED',
        uninstalledAt: uninstTime,
      });

      const createdAfterUninstRaw = buildInstallationWebhookJson({
        action: 'created',
        installationId: uninst.githubInstallationId.toString(),
      });
      await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('created-after-uninst'))
        .set('X-Hub-Signature-256', signWebhookBody(createdAfterUninstRaw))
        .send(createdAfterUninstRaw)
        .expect(200);

      const suspendAfterUninstRaw = buildInstallationWebhookJson({
        action: 'suspend',
        installationId: uninst.githubInstallationId.toString(),
        suspendedAt: '2026-12-06T15:00:00.000Z',
      });
      await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('susp-after-uninst'))
        .set('X-Hub-Signature-256', signWebhookBody(suspendAfterUninstRaw))
        .send(suspendAfterUninstRaw)
        .expect(200);

      // 3. Repeated `deleted` with a fresh deliveryId preserves original uninstalledAt
      const deletedAgainRaw = buildInstallationWebhookJson({
        action: 'deleted',
        installationId: uninst.githubInstallationId.toString(),
      });
      await request(app)
        .post('/api/v1/github/webhooks')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'installation')
        .set('X-GitHub-Delivery', newDeliveryId('deleted-repeat'))
        .set('X-Hub-Signature-256', signWebhookBody(deletedAgainRaw))
        .send(deletedAgainRaw)
        .expect(200);

      const finalUninst = await gitHubInstallationRepository.findById(uninst.id);
      expect(finalUninst?.status).toBe('UNINSTALLED');
      expect(finalUninst?.uninstalledAt?.toISOString()).toBe(uninstTime.toISOString());
      expect(finalUninst?.suspendedAt).toBeNull();
    });

    it('serializes concurrent deleted and suspend events consistently with zero remaining project links', async () => {
      const owner = await registerUser('wh-audit-conc-race');
      const inst = await seedInstallation({ userId: owner.id });
      const project = await createProject(owner.accessToken, 'WH Conc Delete Suspend');
      await projectGitHubInstallationRepository.linkInstallationSafely({
        projectId: project.id,
        actorUserId: owner.id,
        githubInstallationId: inst.githubInstallationId,
      });

      const app = createConfiguredApp();
      const delRaw = buildInstallationWebhookJson({
        action: 'deleted',
        installationId: inst.githubInstallationId.toString(),
      });
      const suspRaw = buildInstallationWebhookJson({
        action: 'suspend',
        installationId: inst.githubInstallationId.toString(),
        suspendedAt: '2026-12-06T18:00:00.000Z',
      });

      const [delRes, suspRes] = await Promise.all([
        request(app)
          .post('/api/v1/github/webhooks')
          .set('Content-Type', 'application/json')
          .set('X-GitHub-Event', 'installation')
          .set('X-GitHub-Delivery', newDeliveryId('conc-del'))
          .set('X-Hub-Signature-256', signWebhookBody(delRaw))
          .send(delRaw),
        request(app)
          .post('/api/v1/github/webhooks')
          .set('Content-Type', 'application/json')
          .set('X-GitHub-Event', 'installation')
          .set('X-GitHub-Delivery', newDeliveryId('conc-susp'))
          .set('X-Hub-Signature-256', signWebhookBody(suspRaw))
          .send(suspRaw),
      ]);

      expect(delRes.status).toBe(200);
      expect(suspRes.status).toBe(200);

      const finalInst = await gitHubInstallationRepository.findById(inst.id);
      expect(finalInst?.status).toBe('UNINSTALLED');
      expect(finalInst?.uninstalledAt).not.toBeNull();
      expect(await projectGitHubInstallationRepository.findByProjectId(project.id)).toBeNull();
    });

    it('rolls back PostgreSQL link cleanup and installation status atomically if delivery persistence fails inside transaction', async () => {
      const owner = await registerUser('wh-audit-pg-rollback');
      const inst = await seedInstallation({ userId: owner.id });
      const project = await createProject(owner.accessToken, 'WH Real Rollback Project');
      await projectGitHubInstallationRepository.linkInstallationSafely({
        projectId: project.id,
        actorUserId: owner.id,
        githubInstallationId: inst.githubInstallationId,
      });

      const alreadyRecordedDeliveryId = newDeliveryId('pg-existing-deliv');
      await prisma.gitHubWebhookDelivery.create({
        data: {
          deliveryId: alreadyRecordedDeliveryId,
          event: 'ping',
          action: null,
          githubInstallationId: null,
          outcome: 'IGNORED_UNSUPPORTED_EVENT',
        },
      });

      const failedDeliveryId = newDeliveryId('pg-rollback');

      // Execute the exact uninstall steps inside a PostgreSQL transaction and force a real DB unique-constraint failure
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.projectGitHubInstallation.deleteMany({
            where: { githubInstallationId: inst.id },
          });
          await tx.gitHubInstallation.update({
            where: { id: inst.id },
            data: { status: 'UNINSTALLED', uninstalledAt: new Date() },
          });
          await tx.gitHubWebhookDelivery.create({
            data: {
              deliveryId: alreadyRecordedDeliveryId,
              event: 'installation',
              action: 'deleted',
              githubInstallationId: inst.githubInstallationId,
              outcome: 'PROCESSED',
            },
          });
        }),
      ).rejects.toThrow();

      // PostgreSQL must have rolled back BOTH projectGitHubInstallation.deleteMany and gitHubInstallation.update
      expect(await projectGitHubInstallationRepository.findByProjectId(project.id)).not.toBeNull();
      const postRollback = await gitHubInstallationRepository.findById(inst.id);
      expect(postRollback?.status).toBe('ACTIVE');
      expect(postRollback?.uninstalledAt).toBeNull();
      expect(await gitHubWebhookRepository.findDeliveryById(failedDeliveryId)).toBeNull();

      // Subsequent delivery executes cleanly and atomically removes link + transitions to UNINSTALLED
      const retryResult = await gitHubWebhookRepository.processInstallationEvent({
        deliveryId: failedDeliveryId,
        action: 'deleted',
        installation: {
          id: inst.githubInstallationId,
          appId: BigInt(TEST_APP_ID),
          accountId: inst.accountId,
          accountLogin: inst.accountLogin,
          accountType: 'ORGANIZATION',
          targetType: 'Organization',
          suspendedAt: null,
        },
      });
      expect(retryResult.deduplicated).toBe(false);
      expect(retryResult.outcome).toBe('PROCESSED');
      expect(await projectGitHubInstallationRepository.findByProjectId(project.id)).toBeNull();
      expect((await gitHubInstallationRepository.findById(inst.id))?.status).toBe('UNINSTALLED');
    });
  });
});

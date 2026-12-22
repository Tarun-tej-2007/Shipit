import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { S3Client } from '@aws-sdk/client-s3';
import {
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type AuthResponse,
  type DeploymentArtifactDTO,
  deploymentArtifactDtoSchema,
  type DeploymentDTO,
  deploymentDtoSchema,
  type ProjectDetailDTO,
  type ProjectEnvironmentDTO,
  type ProjectRole,
} from '@shipit/shared';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { parseArtifactStorageEnv } from '../src/config/artifactStorage.js';
import { parseSecretEncryptionEnv } from '../src/config/env.js';
import { parseBuildSandboxEnv } from '../src/config/sandbox.js';
import {
  createGitHubIntegration,
  FetchGitHubApiClient,
  InMemoryOAuthStateStore,
  parseGitHubEnv,
} from '../src/integrations/github/index.js';
import { createGitHubSourceArchiveService } from '../src/integrations/github/github.source-archive.js';
import { deploymentArtifactRepository } from '../src/repositories/deploymentArtifact.repository.js';
import { deploymentWorkerRepository } from '../src/repositories/deploymentWorker.repository.js';
import { gitHubInstallationRepository } from '../src/repositories/githubInstallation.repository.js';
import { prisma } from '../src/repositories/prisma.js';
import {
  type ArtifactStorageProvider,
  ArtifactStorageError,
  buildArtifactObjectKey,
  LocalArtifactStorageAdapter,
  S3ArtifactStorageAdapter,
} from '../src/services/artifactStorage.js';
import { createDeploymentService } from '../src/services/deployment.service.js';
import { createDeploymentArtifactService } from '../src/services/deploymentArtifact.service.js';
import { createProjectDeploymentService } from '../src/services/projectDeployment.service.js';
import { createSecretEncryptionService } from '../src/utils/secretEncryption.js';
import { createDeploymentWorker } from '../src/workers/deploymentWorker.js';
import type { DockerSandboxClient } from '../src/workers/dockerClient.js';
import { createSandboxedDeploymentExecutor } from '../src/workers/sandboxDeploymentExecutor.js';
import { buildCanonicalUstarTar } from '../src/workers/sourceArchive.js';

const TEST_APP_ID = '554422';
const TEST_WEBHOOK_SECRET = 'artifact-test-webhook-secret-12345';
const TEST_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');

function generateTestKeyPair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
}

function createUniqueBigIntId(): bigint {
  return 9007199254740993n + BigInt(crypto.randomInt(10, 1_000_000_000));
}

function createSampleRepoTarGz(): Buffer {
  const rawTar = buildCanonicalUstarTar(
    [
      {
        path: 'shipit-org-artifact-repo-sha/package.json',
        type: 'file',
        mode: 0o644,
        content: Buffer.from(JSON.stringify({ name: 'artifact-demo', scripts: { build: 'echo ok' } })),
      },
    ],
    { uid: 0, gid: 0 },
  );
  return zlib.gzipSync(rawTar);
}

function createSampleOutputTar(): Buffer {
  return buildCanonicalUstarTar(
    [
      { path: 'dist', type: 'directory', mode: 0o755, content: Buffer.alloc(0) },
      {
        path: 'dist/index.html',
        type: 'file',
        mode: 0o644,
        content: Buffer.from('<!doctype html><html><body>ShipIt Artifact</body></html>'),
      },
      {
        path: 'dist/app.js',
        type: 'file',
        mode: 0o644,
        content: Buffer.from('console.log("built");'),
      },
    ],
    { uid: 10001, gid: 10001 },
  );
}

describe('Phase 2.3.3.3 — Build Artifact Storage, Lease Fencing, API Retrieval & Cleanup', () => {
  const { privateKey } = generateTestKeyPair();
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdInstallationIds: bigint[] = [];
  const tempDirs: string[] = [];

  const artifactRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipit-artifact-int-'));
  tempDirs.push(artifactRootDir);

  const storageEnv = parseArtifactStorageEnv({
    ARTIFACT_STORAGE_ENABLED: 'true',
    ARTIFACT_STORAGE_PROVIDER: 'local',
    ARTIFACT_LOCAL_DIR: artifactRootDir,
    ARTIFACT_MAX_BYTES: '1048576',
    ARTIFACT_RETENTION_DAYS: '30',
    ARTIFACT_UPLOAD_TIMEOUT_MS: '10000',
  });
  if (!storageEnv.enabled || storageEnv.config.provider !== 'LOCAL') {
    throw new Error('Expected enabled local artifact storage config in test');
  }
  const storageConfig = storageEnv.config;
  const localAdapter = new LocalArtifactStorageAdapter(storageConfig);
  const artifactService = createDeploymentArtifactService({ storageProvider: localAdapter });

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
    BUILD_SANDBOX_MAX_LOG_BYTES: '4096',
    BUILD_SANDBOX_MAX_OUTPUT_BYTES: '65536',
    BUILD_SANDBOX_MAX_OUTPUT_FILES: '100',
  });

  const sampleRepoTarGz = createSampleRepoTarGz();
  const githubFetch: typeof fetch = (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/access_tokens')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            token: 'ghs_artifact_test_token',
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        ),
      );
    }
    if (url.includes('/installation/repositories')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            total_count: 1,
            repositories: [
              {
                id: 9007199254748888,
                name: 'artifact-repo',
                full_name: 'shipit-org/artifact-repo',
                private: true,
                default_branch: 'main',
                html_url: 'https://github.com/shipit-org/artifact-repo',
                archived: false,
                disabled: false,
                owner: { id: 9007199254748800, login: 'shipit-org', type: 'Organization' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    }
    if (url.includes('/commits/')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
            commit: { message: 'build artifact snapshot test' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    }
    if (url.includes('/tarball/')) {
      return Promise.resolve(
        new Response(new Uint8Array(sampleRepoTarGz), {
          status: 200,
          headers: { 'content-type': 'application/gzip' },
        }),
      );
    }
    return Promise.resolve(new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 }));
  };

  const githubEnv = parseGitHubEnv({
    GITHUB_APP_ID: TEST_APP_ID,
    GITHUB_APP_CLIENT_ID: 'Iv1.artifacttest',
    GITHUB_APP_CLIENT_SECRET: 'artifact-client-secret',
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_APP_NAME: 'shipit-artifact-test',
    GITHUB_APP_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
  });

  const encryptionProvider = createSecretEncryptionService(
    parseSecretEncryptionEnv({
      ENV_VAR_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      ENV_VAR_ENCRYPTION_KEY_ID: 'k-art',
    }),
  );

  const integration = createGitHubIntegration(githubEnv, {
    apiClient: new FetchGitHubApiClient({ fetchFn: githubFetch }),
    stateStore: new InMemoryOAuthStateStore(false),
  });

  const projectDeploymentService = createProjectDeploymentService({ encryptionProvider });
  const deploymentService = createDeploymentService({
    sourceResolver: integration.sourceResolutionService,
    encryptionProvider,
  });
  const sourceArchiveService = createGitHubSourceArchiveService({
    tokenProvider: integration.installationTokenService,
    discoveryProvider: integration.repositoryDiscoveryService,
    fetchFn: githubFetch,
    expectedAppId: Number(TEST_APP_ID),
  });

  const app = createApp({
    gitHubInstallationService: integration.installationService,
    gitHubWebhookService: integration.webhookService,
    gitHubRepositoryDiscoveryService: integration.repositoryDiscoveryService,
    gitHubSourceResolutionService: integration.sourceResolutionService,
    projectDeploymentService,
    deploymentService,
    deploymentArtifactService: artifactService,
  });

  async function registerUser(prefix: string) {
    const email = `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}@shipit.test`;
    const res = await request(app).post('/api/v1/auth/register').send({
      name: `${prefix} User`,
      email,
      password: 'Password123!',
    });
    expect(res.status).toBe(201);
    const body = res.body as ApiSuccessResponse<AuthResponse>;
    createdUserIds.push(body.data.user.id);
    return {
      user: body.data.user,
      accessToken: body.data.accessToken,
    };
  }

  async function setupProjectWithBuildConfig(prefix: string) {
    const owner = await registerUser(prefix);
    const projectRes = await request(app)
      .post('/api/v1/projects')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ name: `${prefix} Project` });
    expect(projectRes.status).toBe(201);
    const project = (projectRes.body as ApiSuccessResponse<ProjectDetailDTO>).data;
    createdProjectIds.push(project.id);

    const githubInstallationId = createUniqueBigIntId();
    createdInstallationIds.push(githubInstallationId);
    await gitHubInstallationRepository.upsertVerifiedInstallation({
      githubInstallationId,
      appId: BigInt(TEST_APP_ID),
      accountId: createUniqueBigIntId(),
      accountLogin: `artifact-org-${githubInstallationId.toString()}`,
      accountType: 'ORGANIZATION',
      targetType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      connectedByUserId: owner.user.id,
      connectedGithubUserId: createUniqueBigIntId(),
      connectedGithubLogin: 'artifact-gh-owner',
      suspendedAt: null,
    });

    const instRes = await request(app)
      .put(`/api/v1/projects/${project.id}/github/installation`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ installationId: githubInstallationId.toString() });
    expect(instRes.status).toBe(200);

    const repoRes = await request(app)
      .put(`/api/v1/projects/${project.id}/github/repository`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ repositoryId: '9007199254748888' });
    expect(repoRes.status).toBe(200);

    await request(app)
      .put(`/api/v1/projects/${project.id}/deployment-config`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        framework: 'VITE',
        runtime: 'NODEJS',
        runtimeVersion: '20.18.1',
        packageManager: 'NPM',
        installCommand: null,
        buildCommand: 'npm run build',
        startCommand: null,
        rootDirectory: '.',
        outputDirectory: 'dist',
      });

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

  function createMockDocker(exitCode = 0, archiveTar = createSampleOutputTar()): DockerSandboxClient {
    let seq = 0;
    return {
      ping: vi.fn<DockerSandboxClient['ping']>(() => Promise.resolve()),
      ensureImageAvailable: vi.fn<DockerSandboxClient['ensureImageAvailable']>(() => Promise.resolve()),
      createContainer: vi.fn<DockerSandboxClient['createContainer']>(() => {
        seq += 1;
        return Promise.resolve({ id: `ctr-art-${seq}` });
      }),
      startContainer: vi.fn<DockerSandboxClient['startContainer']>(() => Promise.resolve()),
      putArchive: vi.fn<DockerSandboxClient['putArchive']>(() => Promise.resolve()),
      execCommand: vi.fn<DockerSandboxClient['execCommand']>(() =>
        Promise.resolve({ exitCode, logs: 'vite build complete', truncated: false }),
      ),
      getArchive: vi.fn<DockerSandboxClient['getArchive']>(() => Promise.resolve(archiveTar)),
      killContainer: vi.fn<DockerSandboxClient['killContainer']>(() => Promise.resolve()),
      removeContainer: vi.fn<DockerSandboxClient['removeContainer']>(() => Promise.resolve()),
      listManagedContainers: vi.fn<DockerSandboxClient['listManagedContainers']>(() =>
        Promise.resolve([]),
      ),
    };
  }

  afterAll(async () => {
    for (const pid of createdProjectIds) {
      await prisma.$executeRaw`
        UPDATE deployment_artifacts
        SET deleted_at = COALESCE(deleted_at, (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3))
        WHERE project_id = ${pid}::uuid
          AND deleted_at IS NULL
      `.catch(() => undefined);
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
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    for (const dir of tempDirs) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('publishes verified artifact atomically on SUCCEEDED, enforces RBAC/cross-project isolation, streams downloads with SHA-256 verification, and never leaks objectKey', async () => {
    const { owner, project, env } = await setupProjectWithBuildConfig('art-e2e');
    const outsider = await registerUser('art-outsider');

    let viewerToken = '';
    let devToken = '';
    let adminToken = '';
    for (const [rolePrefix, role] of [
      ['art-admin', 'ADMIN'],
      ['art-dev', 'DEVELOPER'],
      ['art-viewer', 'VIEWER'],
    ] as ReadonlyArray<readonly [string, ProjectRole]>) {
      const member = await registerUser(rolePrefix);
      const addRes = await request(app)
        .post(`/api/v1/projects/${project.id}/members`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ email: member.user.email, role });
      expect(addRes.status).toBe(201);
      if (role === 'VIEWER') {
        viewerToken = member.accessToken;
      }
      if (role === 'DEVELOPER') {
        devToken = member.accessToken;
      }
      if (role === 'ADMIN') {
        adminToken = member.accessToken;
      }
    }

    const dep = await queueDeployment(project.id, owner.accessToken, env.id);
    const worker = createDeploymentWorker({
      workerId: 'artifact-worker-1',
      projectId: project.id,
      artifactStorageProvider: localAdapter,
      artifactStorageConfig: storageConfig,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: createMockDocker(0),
        sourceArchiveProvider: sourceArchiveService,
        artifactStorageProvider: localAdapter,
        artifactStorageConfig: storageConfig,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });

    await worker.runOnce();

    // Verify DeploymentDTO + metadata endpoint + schema conformance + zero objectKey/workerId leaks
    const detailRes = await request(app)
      .get(`/api/v1/projects/${project.id}/deployments/${dep.id}`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(detailRes.status).toBe(200);
    const depDto = (detailRes.body as ApiSuccessResponse<DeploymentDTO>).data;
    expect(deploymentDtoSchema.parse(depDto).status).toBe('SUCCEEDED');
    expect(depDto.artifact).not.toBeNull();
    expect(depDto.artifact?.state).toBe('AVAILABLE');
    expect(depDto.artifact?.fileCount).toBe(2);
    expect(depDto.artifact?.outputDirectory).toBe('dist');
    expect((depDto.artifact as unknown as Record<string, unknown>).objectKey).toBeUndefined();
    expect((depDto.artifact as unknown as Record<string, unknown>).workerId).toBeUndefined();

    // Partial unique index prevents a conflicting second AVAILABLE artifact for the same deployment
    await expect(
      prisma.deploymentArtifact.create({
        data: {
          projectId: project.id,
          deploymentId: dep.id,
          attemptCount: 2,
          storageProvider: 'LOCAL',
          objectKey: buildArtifactObjectKey({
            projectId: project.id,
            deploymentId: dep.id,
            attemptCount: 2,
            artifactId: crypto.randomUUID(),
          }),
          state: 'AVAILABLE',
          sha256Digest: 'd'.repeat(64),
          manifestSha256: 'e'.repeat(64),
          totalBytes: 100,
          uncompressedBytes: 200,
          fileCount: 1,
          outputDirectory: 'dist',
        },
      }),
    ).rejects.toThrow();

    // Metadata endpoint parity on /api/projects and /api/v1/projects for all project members
    for (const token of [owner.accessToken, adminToken, devToken, viewerToken]) {
      const metaRes = await request(app)
        .get(`/api/projects/${project.id}/deployments/${dep.id}/artifact`)
        .set('Authorization', `Bearer ${token}`);
      expect(metaRes.status).toBe(200);
      const artDto = (metaRes.body as ApiSuccessResponse<DeploymentArtifactDTO>).data;
      expect(deploymentArtifactDtoSchema.parse(artDto).id).toBe(depDto.artifact!.id);
    }

    // Authenticated download returns exact gzip payload matching stored sha256Digest & safe headers
    const downloadRes = await request(app)
      .get(`/api/v1/projects/${project.id}/deployments/${dep.id}/artifact/download`)
      .set('Authorization', `Bearer ${viewerToken}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });

    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers['content-type']).toContain('application/gzip');
    expect(downloadRes.headers['content-disposition']).toMatch(
      /^attachment; filename="shipit-artifact-[a-f0-9]+-[a-f0-9]+\.tar\.gz"$/,
    );
    expect(downloadRes.headers['x-content-type-options']).toBe('nosniff');
    expect(downloadRes.headers['cache-control']).toBe('private, no-store');
    const bodyBuf = downloadRes.body as Buffer;
    expect(bodyBuf.length).toBe(depDto.artifact!.totalBytes);
    const downloadedSha = crypto.createHash('sha256').update(bodyBuf).digest('hex');
    expect(downloadedSha).toBe(depDto.artifact!.sha256Digest);

    // Unauthenticated & cross-project non-member & invalid UUID checks
    const unauthRes = await request(app).get(
      `/api/v1/projects/${project.id}/deployments/${dep.id}/artifact/download`,
    );
    expect(unauthRes.status).toBe(401);

    const outsiderMeta = await request(app)
      .get(`/api/v1/projects/${project.id}/deployments/${dep.id}/artifact`)
      .set('Authorization', `Bearer ${outsider.accessToken}`);
    expect(outsiderMeta.status).toBe(404);

    const outsiderDl = await request(app)
      .get(`/api/v1/projects/${project.id}/deployments/${dep.id}/artifact/download`)
      .set('Authorization', `Bearer ${outsider.accessToken}`);
    expect(outsiderDl.status).toBe(404);

    const badParam = await request(app)
      .get(`/api/v1/projects/${project.id}/deployments/not-a-uuid/artifact/download`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(badParam.status).toBe(400);
  });

  it('never publishes artifacts for failed builds, mid-upload cancellations, stale leases, or DB publication failures, and cleans up orphans safely', async () => {
    const { owner, project, env } = await setupProjectWithBuildConfig('art-fence');

    // 1. Failed build never creates or publishes an artifact
    const depFail = await queueDeployment(project.id, owner.accessToken, env.id);
    const failWorker = createDeploymentWorker({
      workerId: 'art-fail-w',
      projectId: project.id,
      artifactStorageProvider: localAdapter,
      artifactStorageConfig: storageConfig,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: createMockDocker(1),
        sourceArchiveProvider: sourceArchiveService,
        artifactStorageProvider: localAdapter,
        artifactStorageConfig: storageConfig,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });
    await failWorker.runOnce();
    const failArtRes = await request(app)
      .get(`/api/v1/projects/${project.id}/deployments/${depFail.id}/artifact`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(failArtRes.status).toBe(404);

    // 2. Cancelled mid-upload aborts storage transfer, deletes uploaded object, and returns 409 ARTIFACT_FAILED on download
    const depCancelUpload = await queueDeployment(project.id, owner.accessToken, env.id);
    let uploadStarted!: () => void;
    const uploadStartedPromise = new Promise<void>((resolve) => {
      uploadStarted = resolve;
    });
    const slowAbortStorage: ArtifactStorageProvider = {
      providerName: 'LOCAL',
      putObject: vi.fn<ArtifactStorageProvider['putObject']>((params) => {
        uploadStarted();
        return new Promise((_resolve, reject) => {
          params.abortSignal?.addEventListener('abort', () => {
            reject(new ArtifactStorageError('ARTIFACT_TIMEOUT', 'Upload aborted on cancel'));
          });
        });
      }),
      headObject: (p) => localAdapter.headObject(p),
      getObjectStream: (p) => localAdapter.getObjectStream(p),
      deleteObject: vi.fn<ArtifactStorageProvider['deleteObject']>((p) =>
        localAdapter.deleteObject(p),
      ),
    };

    const cancelWorker = createDeploymentWorker({
      workerId: 'art-cancel-w',
      projectId: project.id,
      leaseDurationMs: 5_000,
      heartbeatIntervalMs: 50,
      artifactStorageProvider: slowAbortStorage,
      artifactStorageConfig: storageConfig,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: createMockDocker(0),
        sourceArchiveProvider: sourceArchiveService,
        artifactStorageProvider: slowAbortStorage,
        artifactStorageConfig: storageConfig,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });

    const cancelRun = cancelWorker.runOnce();
    await uploadStartedPromise;
    await request(app)
      .post(`/api/v1/projects/${project.id}/deployments/${depCancelUpload.id}/cancel`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ reason: 'Cancel mid-artifact upload' });
    await cancelRun;

    const afterCancelDep = await prisma.deployment.findUniqueOrThrow({
      where: { id: depCancelUpload.id },
    });
    expect(afterCancelDep.status).toBe('CANCELLED');
    const cancelDl = await request(app)
      .get(`/api/v1/projects/${project.id}/deployments/${depCancelUpload.id}/artifact/download`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(cancelDl.status).toBe(409);
    expect((cancelDl.body as ApiErrorResponse).error.code).toBe('ARTIFACT_FAILED');

    // 3. Stale worker lease loss during upload: worker1 loses lease while uploading -> worker2 claims attempt 2 and publishes cleanly; worker1 cannot publish nor pollute attempt 2!
    const depRace = await queueDeployment(project.id, owner.accessToken, env.id);
    let w1InPut!: () => void;
    const w1InPutPromise = new Promise<void>((resolve) => {
      w1InPut = resolve;
    });
    let releaseW1Put!: () => void;
    const releaseW1PutPromise = new Promise<void>((resolve) => {
      releaseW1Put = resolve;
    });
    let w1UploadedKey: string | null = null;

    const w1Storage: ArtifactStorageProvider = {
      providerName: 'LOCAL',
      putObject: async (params) => {
        w1UploadedKey = params.objectKey;
        const stored = await localAdapter.putObject(params);
        w1InPut();
        await releaseW1PutPromise;
        return stored;
      },
      headObject: (p) => localAdapter.headObject(p),
      getObjectStream: (p) => localAdapter.getObjectStream(p),
      deleteObject: (p) => localAdapter.deleteObject(p),
    };

    let dropW1Heartbeats = true;
    const flakyW1Repo = {
      ...deploymentWorkerRepository,
      renewLeaseSafely: async (
        params: Parameters<typeof deploymentWorkerRepository.renewLeaseSafely>[0],
      ) => {
        if (dropW1Heartbeats) {
          throw new Error('W1 transient heartbeat DB failure');
        }
        return deploymentWorkerRepository.renewLeaseSafely(params);
      },
    };

    const staleWorker1 = createDeploymentWorker({
      workerId: 'art-stale-w1',
      projectId: project.id,
      workerRepository: flakyW1Repo,
      leaseDurationMs: 120,
      heartbeatIntervalMs: 35,
      artifactStorageProvider: w1Storage,
      artifactStorageConfig: storageConfig,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: createMockDocker(0),
        sourceArchiveProvider: sourceArchiveService,
        artifactStorageProvider: w1Storage,
        artifactStorageConfig: storageConfig,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });

    const healthyWorker2 = createDeploymentWorker({
      workerId: 'art-healthy-w2',
      projectId: project.id,
      leaseDurationMs: 15_000,
      heartbeatIntervalMs: 1_000,
      artifactStorageProvider: localAdapter,
      artifactStorageConfig: storageConfig,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: createMockDocker(0),
        sourceArchiveProvider: sourceArchiveService,
        artifactStorageProvider: localAdapter,
        artifactStorageConfig: storageConfig,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });

    const w1Run = staleWorker1.runOnce();
    await w1InPutPromise;

    // Wait for w1's 120ms lease to expire cleanly in PostgreSQL clock, then worker2 reclaims and completes attempt 2
    await new Promise((resolve) => setTimeout(resolve, 200));
    dropW1Heartbeats = false;
    await healthyWorker2.runOnce();

    // Now unblock w1 AFTER attempt 2 already succeeded
    releaseW1Put();
    await w1Run;

    // w1's stale object was cleaned up; only attempt 2's artifact is AVAILABLE
    expect(w1UploadedKey).not.toBeNull();
    expect(await localAdapter.headObject({ objectKey: w1UploadedKey! })).toBeNull();

    const artifactsForRace = await prisma.deploymentArtifact.findMany({
      where: { deploymentId: depRace.id },
      orderBy: [{ attemptCount: 'asc' }],
    });
    expect(artifactsForRace).toHaveLength(2);
    expect(artifactsForRace[0]?.attemptCount).toBe(1);
    expect(artifactsForRace[0]?.state).toBe('FAILED');
    expect(artifactsForRace[1]?.attemptCount).toBe(2);
    expect(artifactsForRace[1]?.state).toBe('AVAILABLE');

    // 4. Upload succeeds to storage, DB publication throws -> no AVAILABLE row, orphan reconciler deletes object safely
    const depDbCrash = await queueDeployment(project.id, owner.accessToken, env.id);
    const crashRepo = {
      ...deploymentWorkerRepository,
      completeWithLeaseSafely: () => Promise.reject(new Error('Simulated DB outage before publish commit')),
    };
    const crashWorker = createDeploymentWorker({
      workerId: 'art-db-crash-w',
      projectId: project.id,
      workerRepository: crashRepo,
      artifactStorageProvider: localAdapter,
      artifactStorageConfig: storageConfig,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: createMockDocker(0),
        sourceArchiveProvider: sourceArchiveService,
        artifactStorageProvider: localAdapter,
        artifactStorageConfig: storageConfig,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });
    await expect(crashWorker.runOnce()).rejects.toThrow(/Simulated DB outage/);

    const crashArtRows = await prisma.deploymentArtifact.findMany({
      where: { deploymentId: depDbCrash.id },
    });
    expect(crashArtRows).toHaveLength(1);
    expect(crashArtRows[0]?.state).toBe('FAILED');
    expect(await localAdapter.headObject({ objectKey: crashArtRows[0]!.objectKey })).toBeNull();

    // 5. Simulate abandoned UPLOADING row (worker process killed mid-upload) AND active UPLOADING row (must be spared)
    const depOrphanUploading = await queueDeployment(project.id, owner.accessToken, env.id);
    const claimOrphan = await deploymentWorkerRepository.claimNextDeploymentSafely({
      workerId: 'crashed-uploader',
      leaseDurationMs: 100,
      projectId: project.id,
    });
    await deploymentWorkerRepository.markRunningSafely({
      deploymentId: depOrphanUploading.id,
      workerId: 'crashed-uploader',
      leaseToken: claimOrphan!.leaseToken,
      leaseDurationMs: 100,
    });
    const orphanObjKey = buildArtifactObjectKey({
      projectId: project.id,
      deploymentId: depOrphanUploading.id,
      attemptCount: 1,
      artifactId: '66666666-6666-4666-8666-666666666666',
    });
    const orphanPayload = Buffer.from('abandoned-upload-tar-gz');
    const orphanSha = crypto.createHash('sha256').update(orphanPayload).digest('hex');
    await deploymentArtifactRepository.reserveUploadWithLeaseSafely({
      artifactId: '66666666-6666-4666-8666-666666666666',
      projectId: project.id,
      deploymentId: depOrphanUploading.id,
      attemptCount: 1,
      workerId: 'crashed-uploader',
      leaseToken: claimOrphan!.leaseToken,
      storageProvider: 'LOCAL',
      objectKey: orphanObjKey,
      sha256Digest: orphanSha,
      manifestSha256: orphanSha,
      totalBytes: orphanPayload.length,
      uncompressedBytes: orphanPayload.length,
      fileCount: 1,
      outputDirectory: 'dist',
    });
    await localAdapter.putObject({
      objectKey: orphanObjKey,
      body: orphanPayload,
      expectedBytes: orphanPayload.length,
      expectedSha256: orphanSha,
      maxBytes: 10_000,
      contentType: 'application/gzip',
    });

    // Also reserve an active UPLOADING artifact whose lease is valid -> reconciler must SPARE it
    const depActiveUploading = await queueDeployment(project.id, owner.accessToken, env.id);
    const claimActive = await deploymentWorkerRepository.claimNextDeploymentSafely({
      workerId: 'live-uploader',
      leaseDurationMs: 30_000,
      projectId: project.id,
    });
    await deploymentWorkerRepository.markRunningSafely({
      deploymentId: depActiveUploading.id,
      workerId: 'live-uploader',
      leaseToken: claimActive!.leaseToken,
      leaseDurationMs: 30_000,
    });
    const liveObjKey = buildArtifactObjectKey({
      projectId: project.id,
      deploymentId: depActiveUploading.id,
      attemptCount: 1,
      artifactId: '77777777-7777-4777-8777-777777777777',
    });
    await deploymentArtifactRepository.reserveUploadWithLeaseSafely({
      artifactId: '77777777-7777-4777-8777-777777777777',
      projectId: project.id,
      deploymentId: depActiveUploading.id,
      attemptCount: 1,
      workerId: 'live-uploader',
      leaseToken: claimActive!.leaseToken,
      storageProvider: 'LOCAL',
      objectKey: liveObjKey,
      sha256Digest: orphanSha,
      manifestSha256: orphanSha,
      totalBytes: orphanPayload.length,
      uncompressedBytes: orphanPayload.length,
      fileCount: 1,
      outputDirectory: 'dist',
    });
    await localAdapter.putObject({
      objectKey: liveObjKey,
      body: orphanPayload,
      expectedBytes: orphanPayload.length,
      expectedSha256: orphanSha,
      maxBytes: 10_000,
      contentType: 'application/gzip',
    });

    // Active UPLOADING returns 409 ARTIFACT_NOT_READY on download
    const uploadingDl = await request(app)
      .get(`/api/v1/projects/${project.id}/deployments/${depActiveUploading.id}/artifact/download`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(uploadingDl.status).toBe(409);
    expect((uploadingDl.body as ApiErrorResponse).error.code).toBe('ARTIFACT_NOT_READY');

    // Expire orphan uploader's lease + mark race winner's artifact expired by DB clock_timestamp()
    await new Promise((resolve) => setTimeout(resolve, 160));
    await prisma.$executeRaw`
      UPDATE deployment_artifacts
      SET expires_at = ((clock_timestamp() AT TIME ZONE 'UTC') - interval '5 minutes')::timestamp(3)
      WHERE id = ${artifactsForRace[1]!.id}::uuid
    `;

    // Even BEFORE reconciler sweep runs, PostgreSQL clock expiry blocks download immediately with 410 ARTIFACT_EXPIRED
    const expiredDl = await request(app)
      .get(`/api/v1/projects/${project.id}/deployments/${depRace.id}/artifact/download`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(expiredDl.status).toBe(410);
    expect((expiredDl.body as ApiErrorResponse).error.code).toBe('ARTIFACT_EXPIRED');

    // Reconcile orphaned + expired artifacts idempotently without touching active upload
    // Expired artifacts finalize immediately (`deletedObjects >= 1`); recently fenced UPLOADING
    // artifacts transition to `FAILED`, run Pass 1 delete, and stay active tombstones (`deleted_at = NULL`, `tombstone_until = NULL`).
    const firstSweep = await artifactService.reconcileOrphanedAndExpiredArtifacts();
    expect(firstSweep.expiredTransitioned).toBeGreaterThanOrEqual(1);
    expect(firstSweep.deletedObjects).toBeGreaterThanOrEqual(1);
    expect(firstSweep.tombstonePassesCompleted).toBeGreaterThanOrEqual(1);

    expect(await localAdapter.headObject({ objectKey: orphanObjKey })).toBeNull();
    expect(await localAdapter.headObject({ objectKey: artifactsForRace[1]!.objectKey })).toBeNull();
    expect(await localAdapter.headObject({ objectKey: liveObjKey })).not.toBeNull();

    const fencedOrphanRow = await prisma.deploymentArtifact.findUniqueOrThrow({
      where: { id: '66666666-6666-4666-8666-666666666666' },
    });
    expect(fencedOrphanRow.state).toBe('FAILED');
    expect(fencedOrphanRow.deletedAt).toBeNull();
    expect(fencedOrphanRow.cleanupAttempts).toBe(1);
    expect(fencedOrphanRow.tombstoneCheckedAt).not.toBeNull();
    expect(fencedOrphanRow.cleanupAfter).not.toBeNull();
    expect(fencedOrphanRow.tombstoneUntil).toBeNull();

    // Deleted state also returns 410 ARTIFACT_DELETED
    const deletedDl = await request(app)
      .get(`/api/v1/projects/${project.id}/deployments/${depRace.id}/artifact/download`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(deletedDl.status).toBe(410);
    expect((deletedDl.body as ApiErrorResponse).error.code).toBe('ARTIFACT_DELETED');

    // Repeat sweep before tombstone grace expires is idempotent and preserves tombstoned row cleanly
    const secondSweep = await artifactService.reconcileOrphanedAndExpiredArtifacts();
    expect(secondSweep.deletedObjects).toBe(0);
    expect(secondSweep.tombstonePassesCompleted).toBe(0);
    expect(await localAdapter.headObject({ objectKey: liveObjKey })).not.toBeNull();
  });

  it('reclaims S3/local late-completing and post-grace uploads via persistent tombstones, coordinates concurrent workers, retries delete failures, and spares AVAILABLE/newer attempts', async () => {
    const { owner, project, env } = await setupProjectWithBuildConfig('art-tombstone-race');

    // Keep an existing AVAILABLE artifact in the same project to prove failed-upload cleanup never touches AVAILABLE rows
    const depExistingAvail = await queueDeployment(project.id, owner.accessToken, env.id);
    const existingWorker = createDeploymentWorker({
      workerId: 'avail-keeper-w',
      projectId: project.id,
      artifactStorageProvider: localAdapter,
      artifactStorageConfig: storageConfig,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: createMockDocker(0),
        sourceArchiveProvider: sourceArchiveService,
        artifactStorageProvider: localAdapter,
        artifactStorageConfig: storageConfig,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });
    await existingWorker.runOnce();
    const existingAvailArt = await deploymentArtifactRepository.findDisplayArtifactByDeploymentId(
      project.id,
      depExistingAvail.id,
    );
    expect(existingAvailArt?.state).toBe('AVAILABLE');

    // 1. S3 ambiguous timeout: payload sent -> client aborts with timeout -> Pass 1 & Pass 2 run ->
    //    object becomes visible remotely AFTER initial grace period elapsed -> Pass 3 deletes it ->
    //    tombstone remains active indefinitely (>24h simulated) to catch post-horizon remote commits,
    //    respects active cleanup claims, and recovers expired crashed cleanup claims.
    const depS3Timeout = await queueDeployment(project.id, owner.accessToken, env.id);
    const claimS3 = await deploymentWorkerRepository.claimNextDeploymentSafely({
      workerId: 's3-timeout-w1',
      leaseDurationMs: 20_000,
      projectId: project.id,
    });
    expect(claimS3).not.toBeNull();
    await deploymentWorkerRepository.markRunningSafely({
      deploymentId: depS3Timeout.id,
      workerId: 's3-timeout-w1',
      leaseToken: claimS3!.leaseToken,
      leaseDurationMs: 20_000,
    });

    const s3ArtId = '88888888-8888-4888-8888-888888888881';
    const s3ObjKey = buildArtifactObjectKey({
      projectId: project.id,
      deploymentId: depS3Timeout.id,
      attemptCount: 1,
      artifactId: s3ArtId,
    });
    const s3Payload = Buffer.from('ambiguous-remote-s3-commit-payload');
    const s3Sha = crypto.createHash('sha256').update(s3Payload).digest('hex');

    await deploymentArtifactRepository.reserveUploadWithLeaseSafely({
      artifactId: s3ArtId,
      projectId: project.id,
      deploymentId: depS3Timeout.id,
      attemptCount: 1,
      workerId: 's3-timeout-w1',
      leaseToken: claimS3!.leaseToken,
      storageProvider: 'S3',
      objectKey: s3ObjKey,
      sha256Digest: s3Sha,
      manifestSha256: s3Sha,
      totalBytes: s3Payload.length,
      uncompressedBytes: s3Payload.length,
      fileCount: 1,
      outputDirectory: 'dist',
    });

    const remoteObjects = new Map<string, Buffer>();
    let capturedRemoteBucketKey = '';
    const deleteTrace: string[] = [];
    const remoteS3Client = {
      send: vi.fn((cmd: unknown, opts?: { abortSignal?: AbortSignal }) => {
        const cmdName = (cmd as { constructor?: { name?: string } }).constructor?.name;
        const input = (cmd as { input: { Key?: string } }).input;
        if (cmdName === 'PutObjectCommand') {
          capturedRemoteBucketKey = input.Key ?? '';
          // Client aborts on uploadTimeoutMs=40 while payload was accepted server-side (committed asynchronously later!)
          return new Promise((_resolve, reject) => {
            opts?.abortSignal?.addEventListener('abort', () => {
              const abortErr = new Error('Client request timeout');
              abortErr.name = 'AbortError';
              reject(abortErr);
            });
          });
        }
        if (cmdName === 'DeleteObjectCommand') {
          const k = input.Key ?? '';
          deleteTrace.push(k);
          remoteObjects.delete(k);
          return Promise.resolve({});
        }
        if (cmdName === 'HeadObjectCommand') {
          const existing = remoteObjects.get(input.Key ?? '');
          if (!existing) {
            const nf = new Error('NotFound') as Error & { name: string; $metadata: { httpStatusCode: number } };
            nf.name = 'NotFound';
            nf.$metadata = { httpStatusCode: 404 };
            return Promise.reject(nf);
          }
          return Promise.resolve({ ContentLength: existing.length });
        }
        return Promise.resolve({});
      }),
    } as unknown as S3Client;

    const shortGraceMs = 70;
    const maxBackoffMs = 300;
    const s3Adapter = new S3ArtifactStorageAdapter({
      config: {
        provider: 'S3',
        bucket: 'shipit-race-bucket',
        region: 'us-east-1',
        endpoint: 'https://s3.race.test',
        accessKeyId: 'test-ak',
        secretAccessKey: 'test-sk',
        keyPrefix: 'tombstones',
        forcePathStyle: true,
        maxArtifactBytes: 1_048_576,
        retentionDays: 30,
        uploadTimeoutMs: 40,
        cleanupGraceMs: shortGraceMs,
        lifecycleRuleConfigured: true,
      },
      client: remoteS3Client,
      retryBaseDelayMs: 5,
    });

    await expect(
      s3Adapter.putObject({
        objectKey: s3ObjKey,
        body: s3Payload,
        expectedBytes: s3Payload.length,
        expectedSha256: s3Sha,
        maxBytes: 1_048_576,
        contentType: 'application/gzip',
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_TIMEOUT' });

    await deploymentArtifactRepository.markUploadFailedSafely({
      artifactId: s3ArtId,
      deploymentId: depS3Timeout.id,
      projectId: project.id,
      attemptCount: 1,
      failureCode: 'ARTIFACT_TIMEOUT',
      failureMessage: 'Client timed out; remote S3 state ambiguous',
      cleanupGraceMs: shortGraceMs,
    });

    const s3CleanupSvc = createDeploymentArtifactService({
      storageProvider: s3Adapter,
      cleanupGraceMs: shortGraceMs,
      maxTombstoneBackoffMs: maxBackoffMs,
    });

    // Pass 1 delete runs immediately (object not visible yet -> tombstone stays active, deleted_at = NULL)
    const s3Pass1 = await s3CleanupSvc.reconcileOrphanedAndExpiredArtifacts();
    expect(s3Pass1.tombstonePassesCompleted).toBeGreaterThanOrEqual(1);
    const afterS3Pass1 = await prisma.deploymentArtifact.findUniqueOrThrow({ where: { id: s3ArtId } });
    expect(afterS3Pass1.deletedAt).toBeNull();
    expect(afterS3Pass1.tombstoneUntil).toBeNull();
    expect(afterS3Pass1.cleanupAttempts).toBe(1);

    // Wait past initial grace period (cleanup_after = 70ms)
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Concurrent workers run Pass 2 -> ONLY ONE worker executes deleteObject per pass due to cleanup_claim_token;
    // neither worker retires deleted_at!
    const deletesBeforePass2 = deleteTrace.length;
    const [concPassA, concPassB] = await Promise.all([
      s3CleanupSvc.reconcileOrphanedAndExpiredArtifacts(),
      s3CleanupSvc.reconcileOrphanedAndExpiredArtifacts(),
    ]);
    expect(concPassA.tombstonePassesCompleted + concPassB.tombstonePassesCompleted).toBe(1);
    expect(concPassA.deletedObjects + concPassB.deletedObjects).toBe(0);
    expect(deleteTrace.length - deletesBeforePass2).toBe(1);

    const afterS3Pass2 = await prisma.deploymentArtifact.findUniqueOrThrow({ where: { id: s3ArtId } });
    expect(afterS3Pass2.deletedAt).toBeNull();
    expect(afterS3Pass2.cleanupAttempts).toBe(2);

    // NOW the delayed S3 PutObject becomes visible remotely AFTER the initial 70ms grace period ALREADY passed!
    expect(capturedRemoteBucketKey).toBe(`tombstones/${s3ObjKey}`);
    remoteObjects.set(capturedRemoteBucketKey, s3Payload);
    expect(await s3Adapter.headObject({ objectKey: s3ObjKey })).not.toBeNull();

    // Pass 3 runs after next backoff window (140ms): deletes the post-grace S3 object immediately
    // while keeping deleted_at = NULL (indefinite tombstone)!
    await new Promise((resolve) => setTimeout(resolve, 165));
    const s3Pass3 = await s3CleanupSvc.reconcileOrphanedAndExpiredArtifacts();
    expect(s3Pass3.tombstonePassesCompleted).toBeGreaterThanOrEqual(1);
    expect(await s3Adapter.headObject({ objectKey: s3ObjKey })).toBeNull();
    const afterS3Pass3 = await prisma.deploymentArtifact.findUniqueOrThrow({ where: { id: s3ArtId } });
    expect(afterS3Pass3.deletedAt).toBeNull();
    expect(afterS3Pass3.cleanupAttempts).toBe(3);

    // Simulate >24h elapsed horizon AND a late remote object re-appearing after 48h ->
    // indefinite tombstone STILL cleans it instead of retiring!
    await prisma.$executeRaw`
      UPDATE deployment_artifacts
      SET created_at = clock_timestamp() - interval '48 hours',
          updated_at = clock_timestamp() - interval '30 hours',
          cleanup_after = clock_timestamp() - interval '1 minute'
      WHERE id = ${s3ArtId}::uuid
    `;
    remoteObjects.set(capturedRemoteBucketKey, s3Payload);
    const s3Post24h = await s3CleanupSvc.reconcileOrphanedAndExpiredArtifacts();
    expect(s3Post24h.tombstonePassesCompleted).toBeGreaterThanOrEqual(1);
    expect(await s3Adapter.headObject({ objectKey: s3ObjKey })).toBeNull();
    const afterS3Post24h = await prisma.deploymentArtifact.findUniqueOrThrow({ where: { id: s3ArtId } });
    expect(afterS3Post24h.state).toBe('FAILED');
    expect(afterS3Post24h.deletedAt).toBeNull();
    expect(afterS3Post24h.tombstoneUntil).toBeNull();
    expect(afterS3Post24h.cleanupAttempts).toBe(4);
    expect(afterS3Post24h.cleanupClaimToken).toBeNull();
    expect(afterS3Post24h.tombstoneCheckedAt).not.toBeNull();

    // Active unexpired cleanup_claim_token is respected (skipped), while an expired crashed claim is recovered
    await prisma.$executeRaw`
      UPDATE deployment_artifacts
      SET cleanup_claim_token = 'active-worker-token',
          cleanup_claimed_until = clock_timestamp() + interval '30 seconds',
          cleanup_after = clock_timestamp() - interval '1 second'
      WHERE id = ${s3ArtId}::uuid
    `;
    const activeClaimPass = await s3CleanupSvc.reconcileOrphanedAndExpiredArtifacts();
    expect(activeClaimPass.tombstonePassesCompleted).toBe(0);

    await prisma.$executeRaw`
      UPDATE deployment_artifacts
      SET cleanup_claimed_until = clock_timestamp() - interval '5 seconds'
      WHERE id = ${s3ArtId}::uuid
    `;
    remoteObjects.set(capturedRemoteBucketKey, s3Payload);
    const recoveredClaimPass = await s3CleanupSvc.reconcileOrphanedAndExpiredArtifacts();
    expect(recoveredClaimPass.tombstonePassesCompleted).toBeGreaterThanOrEqual(1);
    expect(await s3Adapter.headObject({ objectKey: s3ObjKey })).toBeNull();
    const afterClaimRecovery = await prisma.deploymentArtifact.findUniqueOrThrow({ where: { id: s3ArtId } });
    expect(afterClaimRecovery.deletedAt).toBeNull();
    expect(afterClaimRecovery.cleanupAttempts).toBe(5);
    expect(afterClaimRecovery.cleanupClaimToken).toBeNull();

    // 2. Local adapter rename race + stale worker completion rejection + newer attempt immunity + transient delete failure
    const depLocalRace = await queueDeployment(project.id, owner.accessToken, env.id);
    const claim1 = await deploymentWorkerRepository.claimNextDeploymentSafely({
      workerId: 'local-late-w1',
      leaseDurationMs: 80,
      projectId: project.id,
    });
    await deploymentWorkerRepository.markRunningSafely({
      deploymentId: depLocalRace.id,
      workerId: 'local-late-w1',
      leaseToken: claim1!.leaseToken,
      leaseDurationMs: 80,
    });

    const lateArtifactId = '99999999-9999-4999-8999-999999999991';
    const lateObjKey = buildArtifactObjectKey({
      projectId: project.id,
      deploymentId: depLocalRace.id,
      attemptCount: 1,
      artifactId: lateArtifactId,
    });

    await deploymentArtifactRepository.reserveUploadWithLeaseSafely({
      artifactId: lateArtifactId,
      projectId: project.id,
      deploymentId: depLocalRace.id,
      attemptCount: 1,
      workerId: 'local-late-w1',
      leaseToken: claim1!.leaseToken,
      storageProvider: 'LOCAL',
      objectKey: lateObjKey,
      sha256Digest: s3Sha,
      manifestSha256: s3Sha,
      totalBytes: s3Payload.length,
      uncompressedBytes: s3Payload.length,
      fileCount: 1,
      outputDirectory: 'dist',
    });

    await new Promise((resolve) => setTimeout(resolve, 120));
    await deploymentWorkerRepository.reclaimExpiredLeasesSafely({ projectId: project.id });

    // Simulate transient delete failure on Pass 1 -> claim is released without incrementing attempts or setting tombstoneCheckedAt
    let failLocalDeleteOnce = true;
    const flakyLocalAdapter: ArtifactStorageProvider = {
      providerName: 'LOCAL',
      putObject: (p) => localAdapter.putObject(p),
      headObject: (p) => localAdapter.headObject(p),
      getObjectStream: (p) => localAdapter.getObjectStream(p),
      deleteObject: (p) => {
        if (p.objectKey === lateObjKey && failLocalDeleteOnce) {
          failLocalDeleteOnce = false;
          return Promise.reject(
            new ArtifactStorageError('ARTIFACT_STORAGE_UNAVAILABLE', 'Simulated disk delete error', true),
          );
        }
        return localAdapter.deleteObject(p);
      },
    };
    const localTombstoneSvc = createDeploymentArtifactService({
      storageProvider: flakyLocalAdapter,
      cleanupGraceMs: 60,
      maxTombstoneBackoffMs: 250,
    });

    const failPass = await localTombstoneSvc.reconcileOrphanedAndExpiredArtifacts();
    expect(failPass.failedDeletes).toBeGreaterThanOrEqual(1);
    const afterFailPass = await prisma.deploymentArtifact.findUniqueOrThrow({ where: { id: lateArtifactId } });
    expect(afterFailPass.cleanupClaimToken).toBeNull();
    expect(afterFailPass.tombstoneCheckedAt).toBeNull();
    expect(afterFailPass.deletedAt).toBeNull();

    // Retry Pass 1 succeeds
    const pass1Retry = await localTombstoneSvc.reconcileOrphanedAndExpiredArtifacts();
    expect(pass1Retry.failedDeletes).toBe(0);
    expect(pass1Retry.tombstonePassesCompleted).toBeGreaterThanOrEqual(1);

    // Delayed local rename completes AFTER cleanup Pass 1 deleted target!
    await localAdapter.putObject({
      objectKey: lateObjKey,
      body: s3Payload,
      expectedBytes: s3Payload.length,
      expectedSha256: s3Sha,
      maxBytes: 10_000,
      contentType: 'application/gzip',
    });
    expect(await localAdapter.headObject({ objectKey: lateObjKey })).not.toBeNull();

    // Stale worker cannot publish after cleanup fenced UPLOADING -> FAILED
    const stalePublish = await deploymentWorkerRepository.completeWithLeaseSafely({
      deploymentId: depLocalRace.id,
      workerId: 'local-late-w1',
      leaseToken: claim1!.leaseToken,
      result: {
        outcome: 'SUCCEEDED',
        artifact: {
          artifactId: lateArtifactId,
          objectKey: lateObjKey,
          attemptCount: 1,
          retentionDays: 30,
        },
      },
    });
    expect(stalePublish.applied).toBe(false);

    // Newer attempt 2 succeeds with its own AVAILABLE artifact
    const worker2 = createDeploymentWorker({
      workerId: 'local-attempt2-w2',
      projectId: project.id,
      artifactStorageProvider: localAdapter,
      artifactStorageConfig: storageConfig,
      executor: createSandboxedDeploymentExecutor({
        sandboxEnv: sandboxEnvEnabled,
        dockerClient: createMockDocker(0),
        sourceArchiveProvider: sourceArchiveService,
        artifactStorageProvider: localAdapter,
        artifactStorageConfig: storageConfig,
      }),
      variableResolver: (pId, dId) =>
        deploymentService.resolveDeploymentVariablesForExecution(pId, dId),
    });
    await worker2.runOnce();
    const attempt2Art = await deploymentArtifactRepository.findDisplayArtifactByDeploymentId(
      project.id,
      depLocalRace.id,
    );
    expect(attempt2Art?.attemptCount).toBe(2);
    expect(attempt2Art?.state).toBe('AVAILABLE');

    // Simulate >24h elapsed horizon before delayed local rename completes AND simulate an untracked crashed *.tmp file:
    // persistent tombstone STILL catches & deletes the late local file, keeps deleted_at = NULL, and sweeps stale *.tmp!
    await prisma.$executeRaw`
      UPDATE deployment_artifacts
      SET created_at = clock_timestamp() - interval '36 hours',
          cleanup_after = clock_timestamp() - interval '1 minute'
      WHERE id = ${lateArtifactId}::uuid
    `;
    const siblingTmpPath = `${path.join(artifactRootDir, lateObjKey)}.crashed-worker.tmp`;
    const untrackedCrashedTmpPath = path.join(
      artifactRootDir,
      'projects',
      project.id,
      'deployments',
      '00000000-0000-4000-8000-000000000099',
      'attempts',
      '1',
      'abandoned.tar.gz.worker.tmp',
    );
    const freshTmpPath = `${path.join(artifactRootDir, attempt2Art!.objectKey)}.fresh-active.tmp`;
    await fsp.mkdir(path.dirname(siblingTmpPath), { recursive: true });
    await fsp.writeFile(siblingTmpPath, Buffer.from('sibling-partial-tar'));
    await fsp.mkdir(path.dirname(untrackedCrashedTmpPath), { recursive: true });
    await fsp.writeFile(untrackedCrashedTmpPath, Buffer.from('abandoned-partial-tar'));
    const agedTime = new Date(Date.now() - 120_000);
    await fsp.utimes(untrackedCrashedTmpPath, agedTime, agedTime);
    await fsp.mkdir(path.dirname(freshTmpPath), { recursive: true });
    await fsp.writeFile(freshTmpPath, Buffer.from('active-worker-tmp'));

    const localFinalSvc = createDeploymentArtifactService({
      storageProvider: localAdapter,
      cleanupGraceMs: 60,
      maxTombstoneBackoffMs: 250,
      staleTempFileMaxAgeMs: 10_000,
    });
    const localFinal = await localFinalSvc.reconcileOrphanedAndExpiredArtifacts();
    expect(localFinal.failedDeletes).toBe(0);
    expect(localFinal.tombstonePassesCompleted).toBeGreaterThanOrEqual(1);
    expect(localFinal.staleTempFilesRemoved).toBeGreaterThanOrEqual(1);
    expect(await localAdapter.headObject({ objectKey: lateObjKey })).toBeNull();
    expect(fs.existsSync(siblingTmpPath)).toBe(false);
    expect(fs.existsSync(untrackedCrashedTmpPath)).toBe(false);
    expect(fs.existsSync(freshTmpPath)).toBe(true);
    await fsp.unlink(freshTmpPath).catch(() => {});

    const lateTombstoneAfter = await prisma.deploymentArtifact.findUniqueOrThrow({
      where: { id: lateArtifactId },
    });
    expect(lateTombstoneAfter.state).toBe('FAILED');
    expect(lateTombstoneAfter.deletedAt).toBeNull();
    expect(lateTombstoneAfter.tombstoneUntil).toBeNull();

    // Both attempt 2's AVAILABLE artifact AND existingAvailArt remain untouched and AVAILABLE
    expect(await localAdapter.headObject({ objectKey: attempt2Art!.objectKey })).not.toBeNull();
    expect(await localAdapter.headObject({ objectKey: existingAvailArt!.objectKey })).not.toBeNull();
    const checkExisting = await prisma.deploymentArtifact.findUniqueOrThrow({
      where: { id: existingAvailArt!.id },
    });
    expect(checkExisting.state).toBe('AVAILABLE');
  });

  it('protects active paused uploads exceeding normal sweep age across workers and blocks hard-delete cascades until storage cleanup completes', async () => {
    const { owner, project, env } = await setupProjectWithBuildConfig('art-sweep-delete');

    // 1. Cross-worker active upload .tmp whose mtime is aged well beyond staleTempFileMaxAgeMs:
    //    reconcileOrphanedAndExpiredArtifacts protects it via listActiveUploadingObjectKeysSafely
    //    while still removing truly abandoned aged .tmp files.
    const depSlow = await queueDeployment(project.id, owner.accessToken, env.id);
    const activeClaim = await deploymentWorkerRepository.claimNextDeploymentSafely({
      workerId: 'slow-paused-w1',
      leaseDurationMs: 20_000,
      projectId: project.id,
    });
    expect(activeClaim).not.toBeNull();
    await deploymentWorkerRepository.markRunningSafely({
      deploymentId: depSlow.id,
      workerId: 'slow-paused-w1',
      leaseToken: activeClaim!.leaseToken,
      leaseDurationMs: 20_000,
    });

    const slowPayload = Buffer.from('slow-paused-worker-artifact-payload');
    const slowSha = crypto.createHash('sha256').update(slowPayload).digest('hex');
    const activeArtId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    const activeObjKey = buildArtifactObjectKey({
      projectId: project.id,
      deploymentId: depSlow.id,
      attemptCount: 1,
      artifactId: activeArtId,
    });
    await deploymentArtifactRepository.reserveUploadWithLeaseSafely({
      artifactId: activeArtId,
      projectId: project.id,
      deploymentId: depSlow.id,
      attemptCount: 1,
      workerId: 'slow-paused-w1',
      leaseToken: activeClaim!.leaseToken,
      storageProvider: 'LOCAL',
      objectKey: activeObjKey,
      sha256Digest: slowSha,
      manifestSha256: slowSha,
      totalBytes: slowPayload.length,
      uncompressedBytes: slowPayload.length,
      fileCount: 1,
      outputDirectory: 'dist',
    });

    const activeTmpPath = `${path.join(artifactRootDir, activeObjKey)}.paused-worker.tmp`;
    const abandonedObjKey = buildArtifactObjectKey({
      projectId: project.id,
      deploymentId: depSlow.id,
      attemptCount: 99,
      artifactId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9',
    });
    const abandonedTmpPath = `${path.join(artifactRootDir, abandonedObjKey)}.crashed.tmp`;
    await fsp.mkdir(path.dirname(activeTmpPath), { recursive: true });
    await fsp.writeFile(activeTmpPath, slowPayload);
    await fsp.mkdir(path.dirname(abandonedTmpPath), { recursive: true });
    await fsp.writeFile(abandonedTmpPath, Buffer.from('abandoned-orphan-bytes'));
    const agedTime = new Date(Date.now() - 120_000);
    await fsp.utimes(activeTmpPath, agedTime, agedTime);
    await fsp.utimes(abandonedTmpPath, agedTime, agedTime);

    const shortSweepSvc = createDeploymentArtifactService({
      storageProvider: localAdapter,
      staleTempFileMaxAgeMs: 100,
    });
    const sweepRes = await shortSweepSvc.reconcileOrphanedAndExpiredArtifacts();
    expect(sweepRes.staleTempFilesRemoved).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(activeTmpPath)).toBe(true);
    expect(fs.existsSync(abandonedTmpPath)).toBe(false);

    // Explicit purge fails closed while an active UPLOADING deployment lease exists
    await expect(shortSweepSvc.purgeProjectArtifactsForDeletion(project.id)).rejects.toMatchObject({
      code: 'PROJECT_ARTIFACT_UPLOAD_IN_PROGRESS',
    });

    // Active worker resumes and completes upload cleanly
    await localAdapter.putObject({
      objectKey: activeObjKey,
      body: slowPayload,
      expectedBytes: slowPayload.length,
      expectedSha256: slowSha,
      maxBytes: 10_000,
      contentType: 'application/gzip',
    });
    const published = await deploymentWorkerRepository.completeWithLeaseSafely({
      deploymentId: depSlow.id,
      workerId: 'slow-paused-w1',
      leaseToken: activeClaim!.leaseToken,
      result: {
        outcome: 'SUCCEEDED',
        artifact: {
          artifactId: activeArtId,
          objectKey: activeObjKey,
          attemptCount: 1,
          retentionDays: 30,
        },
      },
    });
    expect(published.applied).toBe(true);
    await fsp.unlink(activeTmpPath).catch(() => {});

    // Also create a FAILED upload tombstone on the same project
    const depTomb = await queueDeployment(project.id, owner.accessToken, env.id);
    const tombClaim = await deploymentWorkerRepository.claimNextDeploymentSafely({
      workerId: 'tomb-guard-w1',
      leaseDurationMs: 20_000,
      projectId: project.id,
    });
    await deploymentWorkerRepository.markRunningSafely({
      deploymentId: depTomb.id,
      workerId: 'tomb-guard-w1',
      leaseToken: tombClaim!.leaseToken,
      leaseDurationMs: 20_000,
    });
    const tombArtId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
    const tombObjKey = buildArtifactObjectKey({
      projectId: project.id,
      deploymentId: depTomb.id,
      attemptCount: 1,
      artifactId: tombArtId,
    });
    await deploymentArtifactRepository.reserveUploadWithLeaseSafely({
      artifactId: tombArtId,
      projectId: project.id,
      deploymentId: depTomb.id,
      attemptCount: 1,
      workerId: 'tomb-guard-w1',
      leaseToken: tombClaim!.leaseToken,
      storageProvider: 'LOCAL',
      objectKey: tombObjKey,
      sha256Digest: slowSha,
      manifestSha256: slowSha,
      totalBytes: slowPayload.length,
      uncompressedBytes: slowPayload.length,
      fileCount: 1,
      outputDirectory: 'dist',
    });
    await deploymentArtifactRepository.markUploadFailedSafely({
      artifactId: tombArtId,
      deploymentId: depTomb.id,
      projectId: project.id,
      attemptCount: 1,
      failureCode: 'ARTIFACT_TIMEOUT',
      failureMessage: 'Tombstone must block cascade delete until reconciled/purged',
    });

    // 2. Direct hard-delete cascades (Deployment or Project) are BLOCKED by DB trigger while deleted_at IS NULL
    await expect(prisma.deployment.delete({ where: { id: depSlow.id } })).rejects.toThrow(
      /before storage cleanup completes|23001/i,
    );
    await expect(prisma.project.delete({ where: { id: project.id } })).rejects.toThrow(
      /before storage cleanup completes|23001/i,
    );
    expect(await localAdapter.headObject({ objectKey: activeObjKey })).not.toBeNull();
    expect(await prisma.project.findUnique({ where: { id: project.id } })).not.toBeNull();

    // Purge retires completed AVAILABLE artifact, checks FAILED tombstone without retiring it,
    // and fails closed with 409 PROJECT_ARTIFACT_CLEANUP_PENDING so hard deletion stays blocked.
    await expect(shortSweepSvc.purgeProjectArtifactsForDeletion(project.id)).rejects.toMatchObject({
      code: 'PROJECT_ARTIFACT_CLEANUP_PENDING',
      statusCode: 409,
    });
    expect(await localAdapter.headObject({ objectKey: activeObjKey })).toBeNull();
    const retiredCompleted = await prisma.deploymentArtifact.findUniqueOrThrow({
      where: { id: activeArtId },
    });
    expect(retiredCompleted.state).toBe('DELETED');
    expect(retiredCompleted.deletedAt).not.toBeNull();

    const retainedTombstone = await prisma.deploymentArtifact.findUniqueOrThrow({
      where: { id: tombArtId },
    });
    expect(retainedTombstone.state).toBe('FAILED');
    expect(retainedTombstone.deletedAt).toBeNull();
    expect(retainedTombstone.tombstoneCheckedAt).not.toBeNull();
    expect(retainedTombstone.cleanupAttempts).toBe(1);

    // Direct cascade remains blocked while FAILED tombstone still has deleted_at IS NULL
    await expect(prisma.project.delete({ where: { id: project.id } })).rejects.toThrow(
      /before storage cleanup completes|23001/i,
    );

    // Normal HTTP project deletion performs soft archival (200) and retains DB row + FAILED tombstone
    const httpArchiveRes = await request(app)
      .delete(`/api/v1/projects/${project.id}`)
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(httpArchiveRes.status).toBe(200);
    const archivedProjectRow = await prisma.project.findUniqueOrThrow({
      where: { id: project.id },
    });
    expect(archivedProjectRow.archivedAt).not.toBeNull();

    // 3. Archived S3 project: a successful deleteObject during purge must NOT retire its FAILED tombstone,
    //    allowing subsequent reconciliation to find and remove a late remote S3 object after project archival.
    const {
      owner: s3Owner,
      project: s3Project,
      env: s3Env,
    } = await setupProjectWithBuildConfig('art-purge-s3-late');
    const depS3Purge = await queueDeployment(s3Project.id, s3Owner.accessToken, s3Env.id);
    const s3PurgeClaim = await deploymentWorkerRepository.claimNextDeploymentSafely({
      workerId: 's3-purge-guard-w1',
      leaseDurationMs: 20_000,
      projectId: s3Project.id,
    });
    await deploymentWorkerRepository.markRunningSafely({
      deploymentId: depS3Purge.id,
      workerId: 's3-purge-guard-w1',
      leaseToken: s3PurgeClaim!.leaseToken,
      leaseDurationMs: 20_000,
    });
    const s3PurgeArtId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
    const s3PurgeKey = buildArtifactObjectKey({
      projectId: s3Project.id,
      deploymentId: depS3Purge.id,
      attemptCount: 1,
      artifactId: s3PurgeArtId,
    });
    await deploymentArtifactRepository.reserveUploadWithLeaseSafely({
      artifactId: s3PurgeArtId,
      projectId: s3Project.id,
      deploymentId: depS3Purge.id,
      attemptCount: 1,
      workerId: 's3-purge-guard-w1',
      leaseToken: s3PurgeClaim!.leaseToken,
      storageProvider: 'S3',
      objectKey: s3PurgeKey,
      sha256Digest: slowSha,
      manifestSha256: slowSha,
      totalBytes: slowPayload.length,
      uncompressedBytes: slowPayload.length,
      fileCount: 1,
      outputDirectory: 'dist',
    });
    await deploymentArtifactRepository.markUploadFailedSafely({
      artifactId: s3PurgeArtId,
      deploymentId: depS3Purge.id,
      projectId: s3Project.id,
      attemptCount: 1,
      failureCode: 'ARTIFACT_TIMEOUT',
      failureMessage: 'Ambiguous S3 timeout on archived project',
      cleanupGraceMs: 50,
    });

    const lateS3Objects = new Map<string, Buffer>();
    const lateS3Deletes: string[] = [];
    const mockPurgeS3Client = {
      send: vi.fn((cmd: unknown) => {
        const cmdName = (cmd as { constructor?: { name?: string } }).constructor?.name;
        const input = (cmd as { input: { Key?: string } }).input;
        const key = input.Key ?? '';
        if (cmdName === 'DeleteObjectCommand') {
          lateS3Deletes.push(key);
          lateS3Objects.delete(key);
          return Promise.resolve({});
        }
        if (cmdName === 'HeadObjectCommand') {
          const found = lateS3Objects.get(key);
          if (!found) {
            const nf = new Error('NotFound') as Error & {
              name: string;
              $metadata: { httpStatusCode: number };
            };
            nf.name = 'NotFound';
            nf.$metadata = { httpStatusCode: 404 };
            return Promise.reject(nf);
          }
          return Promise.resolve({ ContentLength: found.length });
        }
        return Promise.resolve({});
      }),
    } as unknown as S3Client;

    const lateS3Adapter = new S3ArtifactStorageAdapter({
      config: {
        provider: 'S3',
        bucket: 'shipit-purge-bucket',
        region: 'us-east-1',
        endpoint: 'https://s3.purge.test',
        accessKeyId: 'test-ak',
        secretAccessKey: 'test-sk',
        keyPrefix: 'purge-guard',
        forcePathStyle: true,
        maxArtifactBytes: 1_048_576,
        retentionDays: 30,
        uploadTimeoutMs: 40,
        cleanupGraceMs: 50,
        lifecycleRuleConfigured: true,
      },
      client: mockPurgeS3Client,
      retryBaseDelayMs: 5,
    });
    const lateS3Svc = createDeploymentArtifactService({
      storageProvider: lateS3Adapter,
      cleanupGraceMs: 50,
      maxTombstoneBackoffMs: 100,
    });

    // Archive S3 project via normal HTTP DELETE -> soft archival succeeds and retains tombstone
    const s3HttpArchive = await request(app)
      .delete(`/api/v1/projects/${s3Project.id}`)
      .set('Authorization', `Bearer ${s3Owner.accessToken}`);
    expect(s3HttpArchive.status).toBe(200);

    // Purge executes a successful deleteObject, increments attempts without retiring tombstone,
    // and rejects hard-delete with 409 PROJECT_ARTIFACT_CLEANUP_PENDING
    await expect(lateS3Svc.purgeProjectArtifactsForDeletion(s3Project.id)).rejects.toMatchObject({
      code: 'PROJECT_ARTIFACT_CLEANUP_PENDING',
      statusCode: 409,
    });
    expect(lateS3Deletes).toContain(`purge-guard/${s3PurgeKey}`);
    const s3TombAfterPurge = await prisma.deploymentArtifact.findUniqueOrThrow({
      where: { id: s3PurgeArtId },
    });
    expect(s3TombAfterPurge.state).toBe('FAILED');
    expect(s3TombAfterPurge.deletedAt).toBeNull();
    expect(s3TombAfterPurge.cleanupAttempts).toBe(1);

    // Now the remote S3 PutObject commits late AFTER archival & purge deleteObject succeeded!
    lateS3Objects.set(`purge-guard/${s3PurgeKey}`, slowPayload);
    expect(await lateS3Adapter.headObject({ objectKey: s3PurgeKey })).not.toBeNull();

    await prisma.$executeRaw`
      UPDATE deployment_artifacts
      SET cleanup_after = clock_timestamp() - interval '1 second'
      WHERE id = ${s3PurgeArtId}::uuid
    `;
    const postArchiveReconcile = await lateS3Svc.reconcileOrphanedAndExpiredArtifacts();
    expect(postArchiveReconcile.tombstonePassesCompleted).toBeGreaterThanOrEqual(1);
    expect(await lateS3Adapter.headObject({ objectKey: s3PurgeKey })).toBeNull();
    const s3TombAfterReconcile = await prisma.deploymentArtifact.findUniqueOrThrow({
      where: { id: s3PurgeArtId },
    });
    expect(s3TombAfterReconcile.state).toBe('FAILED');
    expect(s3TombAfterReconcile.deletedAt).toBeNull();
    expect(s3TombAfterReconcile.cleanupAttempts).toBe(2);

    // 4. Clean project containing only completed AVAILABLE and EXPIRED artifacts (no FAILED tombstones):
    //    purge deletes objects, retires both rows to DELETED, and permits clean hard deletion.
    const {
      owner: cleanOwner,
      project: cleanProject,
      env: cleanEnv,
    } = await setupProjectWithBuildConfig('art-purge-clean');
    const cleanDeps: string[] = [];
    const cleanArtKeys: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const dep = await queueDeployment(cleanProject.id, cleanOwner.accessToken, cleanEnv.id);
      cleanDeps.push(dep.id);
      const claim = await deploymentWorkerRepository.claimNextDeploymentSafely({
        workerId: `clean-w-${i}`,
        leaseDurationMs: 20_000,
        projectId: cleanProject.id,
      });
      await deploymentWorkerRepository.markRunningSafely({
        deploymentId: dep.id,
        workerId: `clean-w-${i}`,
        leaseToken: claim!.leaseToken,
        leaseDurationMs: 20_000,
      });
      const artId = i === 0 ? 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1' : 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2';
      const objKey = buildArtifactObjectKey({
        projectId: cleanProject.id,
        deploymentId: dep.id,
        attemptCount: 1,
        artifactId: artId,
      });
      cleanArtKeys.push(objKey);
      await deploymentArtifactRepository.reserveUploadWithLeaseSafely({
        artifactId: artId,
        projectId: cleanProject.id,
        deploymentId: dep.id,
        attemptCount: 1,
        workerId: `clean-w-${i}`,
        leaseToken: claim!.leaseToken,
        storageProvider: 'LOCAL',
        objectKey: objKey,
        sha256Digest: slowSha,
        manifestSha256: slowSha,
        totalBytes: slowPayload.length,
        uncompressedBytes: slowPayload.length,
        fileCount: 1,
        outputDirectory: 'dist',
      });
      await localAdapter.putObject({
        objectKey: objKey,
        body: slowPayload,
        expectedBytes: slowPayload.length,
        expectedSha256: slowSha,
        maxBytes: 10_000,
        contentType: 'application/gzip',
      });
      await deploymentWorkerRepository.completeWithLeaseSafely({
        deploymentId: dep.id,
        workerId: `clean-w-${i}`,
        leaseToken: claim!.leaseToken,
        result: {
          outcome: 'SUCCEEDED',
          artifact: {
            artifactId: artId,
            objectKey: objKey,
            attemptCount: 1,
            retentionDays: 30,
          },
        },
      });
    }
    // Transition one completed artifact to EXPIRED before purge
    await prisma.$executeRaw`
      UPDATE deployment_artifacts
      SET expires_at = clock_timestamp() - interval '1 hour'
      WHERE deployment_id = ${cleanDeps[1]!}::uuid
    `;
    await deploymentArtifactRepository.markExpiredAvailableArtifactsSafely(25);

    await expect(prisma.project.delete({ where: { id: cleanProject.id } })).rejects.toThrow(
      /before storage cleanup completes|23001/i,
    );

    const cleanPurge = await shortSweepSvc.purgeProjectArtifactsForDeletion(cleanProject.id);
    expect(cleanPurge.deletedObjects).toBe(2);
    expect(cleanPurge.retiredRows).toBe(2);
    for (const k of cleanArtKeys) {
      expect(await localAdapter.headObject({ objectKey: k })).toBeNull();
    }

    await expect(prisma.project.delete({ where: { id: cleanProject.id } })).resolves.toMatchObject({
      id: cleanProject.id,
    });
  });
});

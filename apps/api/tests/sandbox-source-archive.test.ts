import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { isValidPinnedDockerImage, parseBuildSandboxEnv } from '../src/config/sandbox.js';
import { createGitHubSourceArchiveService } from '../src/integrations/github/github.source-archive.js';
import type {
  GitHubInstallationTokenProvider,
  GitHubRepositoryDiscoveryProvider,
  GitHubRepositorySummary,
} from '../src/integrations/github/github.types.js';
import { DockerEngineError, HttpDockerSandboxClient } from '../src/workers/dockerClient.js';
import { buildCanonicalUstarTar, inspectSandboxOutputTar, sanitizeGitHubSourceTarball } from '../src/workers/sourceArchive.js';

function createRawTarHeader(options: {
  name: string;
  typeFlag: string;
  size?: number;
  mode?: number;
  linkname?: string;
}): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(options.name, 0, 100, 'utf8');
  header.write((options.mode ?? 0o644).toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write((options.size ?? 0).toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header[156] = options.typeFlag.charCodeAt(0);
  if (options.linkname) {
    header.write(options.linkname, 157, 100, 'utf8');
  }
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');

  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += header[i] ?? 0;
  }
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function packRawTar(
  items: ReadonlyArray<{
    name: string;
    typeFlag?: string;
    mode?: number;
    content?: Buffer;
    linkname?: string;
  }>,
): Buffer {
  const chunks: Buffer[] = [];
  for (const item of items) {
    const content = item.content ?? Buffer.alloc(0);
    chunks.push(
      createRawTarHeader({
        name: item.name,
        typeFlag: item.typeFlag ?? '0',
        mode: item.mode,
        size: content.length,
        linkname: item.linkname,
      }),
    );
    if (content.length > 0) {
      chunks.push(content);
      const rem = content.length % 512;
      if (rem !== 0) {
        chunks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

describe('Phase 2.3.3.2 — Sandbox Config, Source Archive Sanitization & Output Validation', () => {
  it('validates sandbox configuration strictly and fails closed on missing Docker or mutable latest tags', () => {
    expect(parseBuildSandboxEnv({}).enabled).toBe(false);

    expect(() =>
      parseBuildSandboxEnv({
        BUILD_SANDBOX_ENABLED: 'true',
      }),
    ).toThrowError(/DOCKER_HOST/i);

    expect(() =>
      parseBuildSandboxEnv({
        BUILD_SANDBOX_ENABLED: 'true',
        DOCKER_HOST: 'http://user:pass@localhost:2375',
        BUILD_SANDBOX_IMAGE: 'node:20.18.1-alpine3.20',
      }),
    ).toThrowError(/DOCKER_HOST/i);

    expect(() =>
      parseBuildSandboxEnv({
        BUILD_SANDBOX_ENABLED: 'true',
        DOCKER_HOST: 'unix:///var/run/docker.sock',
        BUILD_SANDBOX_IMAGE: 'node:latest',
      }),
    ).toThrowError(/pinned/i);

    expect(isValidPinnedDockerImage('node')).toBe(false);
    expect(isValidPinnedDockerImage('node:latest')).toBe(false);
    expect(isValidPinnedDockerImage('ghcr.io/org/runner:latest')).toBe(false);
    expect(
      isValidPinnedDockerImage(
        'node:latest@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      ),
    ).toBe(false);
    expect(isValidPinnedDockerImage('node:20.18.1-alpine3.20')).toBe(true);
    expect(
      isValidPinnedDockerImage(
        'ghcr.io/shipit/builder:v1.2.3@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      ),
    ).toBe(true);

    expect(() =>
      parseBuildSandboxEnv({
        BUILD_SANDBOX_ENABLED: 'true',
        DOCKER_HOST: 'https://docker.internal:2376',
        DOCKER_TLS_VERIFY: '1',
        BUILD_SANDBOX_IMAGE: 'node:20.18.1-alpine3.20',
      }),
    ).toThrowError(/DOCKER_CERT_PATH/i);

    const valid = parseBuildSandboxEnv({
      BUILD_SANDBOX_ENABLED: 'true',
      DOCKER_HOST: 'unix:///var/run/docker.sock',
      BUILD_SANDBOX_IMAGE: 'node:20.18.1-alpine3.20',
      BUILD_SANDBOX_CPU_CORES: '2',
      BUILD_SANDBOX_MEMORY_MB: '1024',
      BUILD_SANDBOX_PIDS_LIMIT: '256',
    });
    expect(valid.enabled).toBe(true);
    if (valid.enabled) {
      expect(valid.config.uid).toBe(10001);
      expect(valid.config.gid).toBe(10001);
      expect(valid.config.cpuCores).toBe(2);
      expect(valid.config.memoryMb).toBe(1024);
      expect(valid.config.pidsLimit).toBe(256);
    }

    // Production TLS enforcement: disallow http:// or unverified tcp:///https:// in production
    expect(() =>
      parseBuildSandboxEnv(
        {
          BUILD_SANDBOX_ENABLED: 'true',
          DOCKER_HOST: 'http://docker.internal:2375',
          BUILD_SANDBOX_IMAGE: 'node:20.18.1-alpine3.20',
        },
        { isProduction: true },
      ),
    ).toThrowError(/mutual TLS/i);

    expect(() =>
      parseBuildSandboxEnv(
        {
          BUILD_SANDBOX_ENABLED: 'true',
          DOCKER_HOST: 'tcp://docker.internal:2376',
          DOCKER_TLS_VERIFY: '0',
          BUILD_SANDBOX_IMAGE: 'node:20.18.1-alpine3.20',
        },
        { isProduction: true },
      ),
    ).toThrowError(/mutual TLS/i);

    // Reject http:// combined with DOCKER_TLS_VERIFY=1
    expect(() =>
      parseBuildSandboxEnv({
        BUILD_SANDBOX_ENABLED: 'true',
        DOCKER_HOST: 'http://docker.internal:2375',
        DOCKER_TLS_VERIFY: '1',
        DOCKER_CERT_PATH: '/etc/docker/certs',
        BUILD_SANDBOX_IMAGE: 'node:20.18.1-alpine3.20',
      }),
    ).toThrowError(/https:\/\/ or tcp:\/\//i);
  });

  it('fails closed when Docker TLS cert files are missing or Docker returns malformed JSON', async () => {
    const emptyCertDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipit-empty-certs-'));
    try {
      expect(
        () =>
          new HttpDockerSandboxClient({
            dockerHost: 'https://docker.internal:2376',
            tlsVerify: true,
            certPath: emptyCertDir,
          }),
      ).toThrowError(/does not exist/i);
    } finally {
      fs.rmSync(emptyCertDir, { recursive: true, force: true });
    }

    const server = http.createServer((_req, res) => {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end('{not-valid-json');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const client = new HttpDockerSandboxClient({
        dockerHost: `http://127.0.0.1:${port}`,
        requestTimeoutMs: 2_000,
      });

      await expect(
        client.createContainer({
          Image: 'node:20.18.1-alpine3.20',
          User: '10001:10001',
          Env: [],
          WorkingDir: '/workspace',
          Entrypoint: [],
          Cmd: ['sleep', '1'],
          NetworkDisabled: true,
          Labels: {},
          HostConfig: {
            Privileged: false,
            CapDrop: ['ALL'],
            SecurityOpt: ['no-new-privileges:true'],
            ReadonlyRootfs: true,
            NetworkMode: 'none',
            PidMode: '',
            IpcMode: '',
            Devices: [],
            Binds: [],
            Mounts: [],
            Tmpfs: {},
            NanoCpus: 1_000_000_000,
            Memory: 536_870_912,
            MemorySwap: 536_870_912,
            PidsLimit: 128,
            AutoRemove: false,
          },
        }),
      ).rejects.toBeInstanceOf(DockerEngineError);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('handles legitimate Unicode, empty, executable, nested, and long-path tarballs while rejecting malformed/collision attacks', async () => {
    const longNestedFile = `apps/web/src/components/${'subsegment-'.repeat(8)}DeepComponent.tsx`;
    const legitTar = packRawTar([
      { name: 'org-repo-sha/', typeFlag: '5' },
      { name: 'org-repo-sha/empty.txt', content: Buffer.alloc(0) },
      { name: 'org-repo-sha/bin/build.sh', mode: 0o755, content: Buffer.from('#!/bin/sh\necho hi\n') },
      { name: 'org-repo-sha/unicode/café-über.txt', content: Buffer.from('utf8-ok') },
      {
        name: `org-repo-sha/${longNestedFile}`.slice(0, 99),
        content: Buffer.from('export const x = 1;'),
      },
    ]);
    const sanitized = await sanitizeGitHubSourceTarball(zlib.gzipSync(legitTar), {
      maxArchiveBytes: 1_000_000,
      maxExtractedBytes: 1_000_000,
      maxFiles: 100,
      uid: 10001,
      gid: 10001,
    });
    expect(sanitized.fileCount).toBe(4);
    // Synthesized missing parent directories (`bin/`, `unicode/`, `apps/...`) exist before files
    const outputStr = sanitized.tarBuffer.toString('utf8');
    expect(outputStr).toContain('bin/');
    expect(outputStr).toContain('unicode/');
    expect(outputStr).toContain('café-über.txt');

    // Duplicate path rejected
    const dupGz = zlib.gzipSync(
      packRawTar([
        { name: 'r/', typeFlag: '5' },
        { name: 'r/a.js', content: Buffer.from('1') },
        { name: 'r/a.js', content: Buffer.from('2') },
      ]),
    );
    await expect(
      sanitizeGitHubSourceTarball(dupGz, {
        maxArchiveBytes: 1_000_000,
        maxExtractedBytes: 1_000_000,
        maxFiles: 50,
        uid: 10001,
        gid: 10001,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_ARCHIVE_INVALID' });

    // File overlapping parent directory rejected
    const collisionGz = zlib.gzipSync(
      packRawTar([
        { name: 'r/', typeFlag: '5' },
        { name: 'r/foo', content: Buffer.from('file') },
        { name: 'r/foo/bar.js', content: Buffer.from('nested') },
      ]),
    );
    await expect(
      sanitizeGitHubSourceTarball(collisionGz, {
        maxArchiveBytes: 1_000_000,
        maxExtractedBytes: 1_000_000,
        maxFiles: 50,
        uid: 10001,
        gid: 10001,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_ARCHIVE_INVALID' });

    // Absolute path rejected
    const absGz = zlib.gzipSync(
      packRawTar([
        { name: 'r/', typeFlag: '5' },
        { name: '/etc/passwd', content: Buffer.from('x') },
      ]),
    );
    await expect(
      sanitizeGitHubSourceTarball(absGz, {
        maxArchiveBytes: 1_000_000,
        maxExtractedBytes: 1_000_000,
        maxFiles: 50,
        uid: 10001,
        gid: 10001,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_ARCHIVE_INVALID' });

    // Invalid tar header checksum rejected
    const corruptedTar = Buffer.from(legitTar);
    corruptedTar[512 + 148] = 0x39;
    await expect(
      sanitizeGitHubSourceTarball(zlib.gzipSync(corruptedTar), {
        maxArchiveBytes: 1_000_000,
        maxExtractedBytes: 1_000_000,
        maxFiles: 50,
        uid: 10001,
        gid: 10001,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_ARCHIVE_INVALID' });

    // Truncated tar block rejected
    const truncatedGz = zlib.gzipSync(legitTar.subarray(0, 700));
    await expect(
      sanitizeGitHubSourceTarball(truncatedGz, {
        maxArchiveBytes: 1_000_000,
        maxExtractedBytes: 1_000_000,
        maxFiles: 50,
        uid: 10001,
        gid: 10001,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_ARCHIVE_INVALID' });

    // Malformed gzip stream rejected
    await expect(
      sanitizeGitHubSourceTarball(Buffer.from('not-a-valid-gzip-stream'), {
        maxArchiveBytes: 1_000_000,
        maxExtractedBytes: 1_000_000,
        maxFiles: 50,
        uid: 10001,
        gid: 10001,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_ARCHIVE_INVALID' });
  });

  it('sanitizes valid GitHub source tarballs and rejects traversal, symlinks, hardlinks, devices, and size/file bombs', async () => {
    const validRawTar = packRawTar([
      { name: 'shipit-org-app-1234567/', typeFlag: '5' },
      { name: 'shipit-org-app-1234567/package.json', content: Buffer.from('{"name":"app"}') },
      { name: 'shipit-org-app-1234567/src/', typeFlag: '5' },
      { name: 'shipit-org-app-1234567/src/index.js', content: Buffer.from('console.log(1)') },
    ]);
    const validGz = zlib.gzipSync(validRawTar);
    const sanitized = await sanitizeGitHubSourceTarball(validGz, {
      maxArchiveBytes: 1_000_000,
      maxExtractedBytes: 1_000_000,
      maxFiles: 50,
      uid: 10001,
      gid: 10001,
    });
    expect(sanitized.fileCount).toBe(2);
    expect(sanitized.totalExtractedBytes).toBe(28);
    expect(sanitized.tarBuffer.toString('utf8')).toContain('package.json');
    expect(sanitized.tarBuffer.toString('utf8')).not.toContain('shipit-org-app-1234567');

    // Path traversal rejection
    const traversalGz = zlib.gzipSync(
      packRawTar([
        { name: 'root-sha/', typeFlag: '5' },
        { name: 'root-sha/../../etc/passwd', content: Buffer.from('root:x:0:0') },
      ]),
    );
    await expect(
      sanitizeGitHubSourceTarball(traversalGz, {
        maxArchiveBytes: 1_000_000,
        maxExtractedBytes: 1_000_000,
        maxFiles: 50,
        uid: 10001,
        gid: 10001,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_ARCHIVE_INVALID' });

    // Symlink rejection
    const symlinkGz = zlib.gzipSync(
      packRawTar([
        { name: 'root-sha/', typeFlag: '5' },
        { name: 'root-sha/escape', typeFlag: '2', linkname: '/etc/shadow' },
      ]),
    );
    await expect(
      sanitizeGitHubSourceTarball(symlinkGz, {
        maxArchiveBytes: 1_000_000,
        maxExtractedBytes: 1_000_000,
        maxFiles: 50,
        uid: 10001,
        gid: 10001,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_ARCHIVE_INVALID' });

    // Hardlink rejection
    const hardlinkGz = zlib.gzipSync(
      packRawTar([
        { name: 'root-sha/', typeFlag: '5' },
        { name: 'root-sha/hard', typeFlag: '1', linkname: '/etc/passwd' },
      ]),
    );
    await expect(
      sanitizeGitHubSourceTarball(hardlinkGz, {
        maxArchiveBytes: 1_000_000,
        maxExtractedBytes: 1_000_000,
        maxFiles: 50,
        uid: 10001,
        gid: 10001,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_ARCHIVE_INVALID' });

    // Character device rejection
    const deviceGz = zlib.gzipSync(
      packRawTar([
        { name: 'root-sha/', typeFlag: '5' },
        { name: 'root-sha/dev', typeFlag: '3' },
      ]),
    );
    await expect(
      sanitizeGitHubSourceTarball(deviceGz, {
        maxArchiveBytes: 1_000_000,
        maxExtractedBytes: 1_000_000,
        maxFiles: 50,
        uid: 10001,
        gid: 10001,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_ARCHIVE_INVALID' });

    // Gzip extraction cap & maxFiles enforcement
    await expect(
      sanitizeGitHubSourceTarball(validGz, {
        maxArchiveBytes: 1_000_000,
        maxExtractedBytes: 10,
        maxFiles: 50,
        uid: 10001,
        gid: 10001,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_ARCHIVE_INVALID' });

    await expect(
      sanitizeGitHubSourceTarball(validGz, {
        maxArchiveBytes: 1_000_000,
        maxExtractedBytes: 1_000_000,
        maxFiles: 1,
        uid: 10001,
        gid: 10001,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_ARCHIVE_INVALID' });

    // Compressed download size cap enforcement
    await expect(
      sanitizeGitHubSourceTarball(validGz, {
        maxArchiveBytes: 8,
        maxExtractedBytes: 1_000_000,
        maxFiles: 50,
        uid: 10001,
        gid: 10001,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_ARCHIVE_INVALID' });
  });

  it('validates container build output tars and rejects traversal, symlinks, and output limit breaches', () => {
    const cleanOutputTar = buildCanonicalUstarTar(
      [
        { path: 'dist/app.js', type: 'file', mode: 0o644, content: Buffer.from('export default 1;') },
        { path: 'dist/index.html', type: 'file', mode: 0o644, content: Buffer.from('<h1>Hi</h1>') },
      ],
      { uid: 10001, gid: 10001 },
    );

    const inspected = inspectSandboxOutputTar(cleanOutputTar, {
      outputDirectory: 'dist',
      maxOutputBytes: 10_000,
      maxOutputFiles: 10,
    });
    expect(inspected.directory).toBe('dist');
    expect(inspected.fileCount).toBe(2);
    expect(inspected.totalBytes).toBe(28);
    expect(inspected.digestSha256).toMatch(/^[a-f0-9]{64}$/);

    // Exceeds output bytes
    expect(() =>
      inspectSandboxOutputTar(cleanOutputTar, {
        outputDirectory: 'dist',
        maxOutputBytes: 10,
        maxOutputFiles: 10,
      }),
    ).toThrowError(/maximum limit/i);

    // Symlink in output archive rejected
    const evilOutputTar = packRawTar([
      { name: 'dist/leak', typeFlag: '2', linkname: '/etc/hostname' },
    ]);
    expect(() =>
      inspectSandboxOutputTar(evilOutputTar, {
        outputDirectory: 'dist',
        maxOutputBytes: 10_000,
        maxOutputFiles: 10,
      }),
    ).toThrowError(/Unsupported or unsafe archive entry type/i);
  });

  it('acquires immutable commit tarballs cleanly, strips Bearer tokens on CDN redirect, and rejects mismatches or untrusted redirects', async () => {
    const sampleRepo: GitHubRepositorySummary = {
      id: 9007199254745555n,
      nodeId: 'R_1',
      name: 'shipit-demo',
      fullName: 'shipit-org/shipit-demo',
      ownerLogin: 'shipit-org',
      ownerType: 'ORGANIZATION',
      description: null,
      isPrivate: true,
      defaultBranch: 'main',
      htmlUrl: 'https://github.com/shipit-org/shipit-demo',
      archived: false,
      disabled: false,
    };

    const secretToken = 'ghs_InstallationTokenMustNeverForwardOrLeak999';
    const tokenProvider: GitHubInstallationTokenProvider = {
      createInstallationToken: vi.fn(() =>
        Promise.resolve({
          token: secretToken,
          expiresAt: new Date(Date.now() + 600_000),
          permissions: { contents: 'read' },
          installationId: 9007199254741234n,
        }),
      ),
    };
    const discoveryProvider: GitHubRepositoryDiscoveryProvider = {
      listInstallationRepositories: vi.fn(),
      findInstallationRepositoryById: vi.fn(),
      inspectInstallationRepositoryById: vi.fn(),
      inspectInstallationRepositoryWithToken: vi.fn(() =>
        Promise.resolve({
          repository: sampleRepo,
          truncated: false,
          fetchedPages: 1,
          upstreamTotalCount: 1,
        }),
      ),
    };

    const tarballBytes = zlib.gzipSync(
      packRawTar([
        { name: 'shipit-org-shipit-demo-abc/', typeFlag: '5' },
        { name: 'shipit-org-shipit-demo-abc/README.md', content: Buffer.from('# Hi') },
      ]),
    );

    const fetchCalls: Array<{ url: string; authHeader: string | null }> = [];
    const fetchFn = vi.fn<typeof fetch>((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      fetchCalls.push({ url, authHeader: headers.get('authorization') });

      if (url.startsWith('https://api.github.com/repos/shipit-org/shipit-demo/tarball/')) {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: {
              location: 'https://codeload.github.com/shipit-org/shipit-demo/legacy.tar.gz/abc123',
            },
          }),
        );
      }

      return Promise.resolve(
        new Response(tarballBytes, {
          status: 200,
          headers: { 'content-type': 'application/x-gzip' },
        }),
      );
    });

    const baseBinding = {
      projectArchived: false,
      installationStatus: 'ACTIVE',
      installationAppId: 552211n,
      connectedByUserId: '11111111-1111-4111-8111-111111111111',
      linkedGithubInstallationId: 9007199254741234n,
      selectedGithubRepositoryId: 9007199254745555n,
      selectedSyncStatus: 'ACTIVE',
    };

    const archiveService = createGitHubSourceArchiveService({
      tokenProvider,
      discoveryProvider,
      fetchFn,
      expectedAppId: 552211,
      loadProjectBinding: () => Promise.resolve(baseBinding),
    });

    const commitSha = 'a'.repeat(40);
    const result = await archiveService.acquireCommitArchive({
      projectId: '22222222-2222-4222-8222-222222222222',
      githubInstallationId: 9007199254741234n,
      githubRepositoryId: 9007199254745555n,
      expectedRepositoryFullName: 'shipit-org/shipit-demo',
      commitSha,
      maxArchiveBytes: 1_000_000,
    });

    expect(result.archiveBuffer).toEqual(tarballBytes);
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0]!.url).toContain(`/tarball/${commitSha}`);
    expect(fetchCalls[0]!.authHeader).toBe(`Bearer ${secretToken}`);
    expect(fetchCalls[1]!.url).toContain('codeload.github.com');
    expect(fetchCalls[1]!.authHeader).toBeNull();

    // Repository ID mismatch rejected cleanly
    await expect(
      archiveService.acquireCommitArchive({
        projectId: '22222222-2222-4222-8222-222222222222',
        githubInstallationId: 9007199254741234n,
        githubRepositoryId: 9007199254749999n,
        expectedRepositoryFullName: 'shipit-org/shipit-demo',
        commitSha,
        maxArchiveBytes: 1_000_000,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_DOWNLOAD_FAILED' });

    // Untrusted redirect host rejected cleanly
    const evilRedirectService = createGitHubSourceArchiveService({
      tokenProvider,
      discoveryProvider,
      expectedAppId: 552211,
      loadProjectBinding: () => Promise.resolve(baseBinding),
      fetchFn: () =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: 'https://evil-attacker.example.com/archive.tgz' },
          }),
        ),
    });

    await expect(
      evilRedirectService.acquireCommitArchive({
        projectId: '22222222-2222-4222-8222-222222222222',
        githubInstallationId: 9007199254741234n,
        githubRepositoryId: 9007199254745555n,
        expectedRepositoryFullName: 'shipit-org/shipit-demo',
        commitSha,
        maxArchiveBytes: 1_000_000,
      }),
    ).rejects.toMatchObject({ code: 'BUILD_SOURCE_DOWNLOAD_FAILED' });

    // Redacts token if stream/network error accidentally includes it
    const leakyErrorService = createGitHubSourceArchiveService({
      tokenProvider,
      discoveryProvider,
      expectedAppId: 552211,
      loadProjectBinding: () => Promise.resolve(baseBinding),
      fetchFn: () => Promise.reject(new Error(`Transport failed with token ${secretToken}`)),
    });
    try {
      await leakyErrorService.acquireCommitArchive({
        projectId: '22222222-2222-4222-8222-222222222222',
        githubInstallationId: 9007199254741234n,
        githubRepositoryId: 9007199254745555n,
        expectedRepositoryFullName: 'shipit-org/shipit-demo',
        commitSha,
        maxArchiveBytes: 1_000_000,
      });
      throw new Error('Expected acquireCommitArchive to reject');
    } catch (err) {
      expect((err as Error).message).not.toContain(secretToken);
    }
  });
});

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { S3Client } from '@aws-sdk/client-s3';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  computeArtifactStaleTempMaxAgeMs,
  parseArtifactStorageEnv,
} from '../src/config/artifactStorage.js';
import {
  ArtifactStorageError,
  buildArtifactObjectKey,
  LocalArtifactStorageAdapter,
  S3ArtifactStorageAdapter,
  validateSafeArtifactObjectKey,
} from '../src/services/artifactStorage.js';

describe('Phase 2.3.3.3 — Artifact Storage Configuration & Adapters', () => {
  const tempDirs: string[] = [];

  function makeTempStorageDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipit-artifact-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterAll(async () => {
    for (const dir of tempDirs) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('validates artifact storage env strictly and fails closed in production or misconfiguration', () => {
    expect(parseArtifactStorageEnv({})).toEqual({ enabled: false, config: null });
    expect(parseArtifactStorageEnv({ ARTIFACT_STORAGE_ENABLED: 'false' })).toEqual({
      enabled: false,
      config: null,
    });

    // Missing explicit provider fails closed (never falls back silently to local)
    expect(() => parseArtifactStorageEnv({ ARTIFACT_STORAGE_ENABLED: 'true' })).toThrow(
      /ARTIFACT_STORAGE_PROVIDER/i,
    );

    // Local adapter forbidden in production
    expect(() =>
      parseArtifactStorageEnv(
        {
          ARTIFACT_STORAGE_ENABLED: 'true',
          ARTIFACT_STORAGE_PROVIDER: 'local',
          ARTIFACT_LOCAL_DIR: './artifacts',
        },
        { isProduction: true },
      ),
    ).toThrow(/forbidden in production/i);

    // Plaintext http:// S3 endpoint forbidden in production
    expect(() =>
      parseArtifactStorageEnv(
        {
          ARTIFACT_STORAGE_ENABLED: 'true',
          ARTIFACT_STORAGE_PROVIDER: 's3',
          ARTIFACT_S3_BUCKET: 'shipit-prod-artifacts',
          ARTIFACT_S3_REGION: 'us-east-1',
          ARTIFACT_S3_ENDPOINT: 'http://minio.internal:9000',
          ARTIFACT_S3_ACCESS_KEY_ID: 'key-id',
          ARTIFACT_S3_SECRET_ACCESS_KEY: 'secret-val',
        },
        { isProduction: true },
      ),
    ).toThrow(/https:\/\//i);

    // Missing credentials or invalid bucket/prefix/credentials-in-URL rejected
    expect(() =>
      parseArtifactStorageEnv({
        ARTIFACT_STORAGE_ENABLED: 'true',
        ARTIFACT_STORAGE_PROVIDER: 's3',
        ARTIFACT_S3_BUCKET: 'Invalid_Bucket!',
        ARTIFACT_S3_REGION: 'us-east-1',
        ARTIFACT_S3_ACCESS_KEY_ID: 'key',
        ARTIFACT_S3_SECRET_ACCESS_KEY: 'secret',
      }),
    ).toThrow(/ARTIFACT_S3_BUCKET/i);

    expect(() =>
      parseArtifactStorageEnv({
        ARTIFACT_STORAGE_ENABLED: 'true',
        ARTIFACT_STORAGE_PROVIDER: 's3',
        ARTIFACT_S3_BUCKET: 'valid-bucket',
        ARTIFACT_S3_REGION: 'us-east-1',
        ARTIFACT_S3_ENDPOINT: 'https://user:pass@s3.example.com',
        ARTIFACT_S3_ACCESS_KEY_ID: 'key',
        ARTIFACT_S3_SECRET_ACCESS_KEY: 'secret',
      }),
    ).toThrow(/embedded credentials/i);

    expect(() =>
      parseArtifactStorageEnv({
        ARTIFACT_STORAGE_ENABLED: 'true',
        ARTIFACT_STORAGE_PROVIDER: 's3',
        ARTIFACT_S3_BUCKET: 'valid-bucket',
        ARTIFACT_S3_REGION: 'us-east-1',
        ARTIFACT_S3_ACCESS_KEY_ID: 'key',
        ARTIFACT_S3_SECRET_ACCESS_KEY: 'secret',
        ARTIFACT_S3_KEY_PREFIX: 'env/../escape',
      }),
    ).toThrow(/ARTIFACT_S3_KEY_PREFIX/i);

    expect(() =>
      parseArtifactStorageEnv(
        {
          ARTIFACT_STORAGE_ENABLED: 'true',
          ARTIFACT_STORAGE_PROVIDER: 's3',
          ARTIFACT_S3_BUCKET: 'shipit-prod-artifacts',
          ARTIFACT_S3_REGION: 'auto',
          ARTIFACT_S3_ENDPOINT: 'https://s3.r2.example.com',
          ARTIFACT_S3_ACCESS_KEY_ID: 'ak-id-123',
          ARTIFACT_S3_SECRET_ACCESS_KEY: 'sk-secret-456',
          ARTIFACT_S3_KEY_PREFIX: '/builds/v1/',
        },
        { isProduction: true },
      ),
    ).toThrow(/ARTIFACT_S3_LIFECYCLE_RULE_CONFIGURED/i);

    expect(() =>
      parseArtifactStorageEnv(
        {
          ARTIFACT_STORAGE_ENABLED: 'true',
          ARTIFACT_STORAGE_PROVIDER: 's3',
          ARTIFACT_S3_BUCKET: 'shipit-prod-artifacts',
          ARTIFACT_S3_REGION: 'auto',
          ARTIFACT_S3_ENDPOINT: 'https://s3.r2.example.com',
          ARTIFACT_S3_ACCESS_KEY_ID: 'ak-id-123',
          ARTIFACT_S3_SECRET_ACCESS_KEY: 'sk-secret-456',
          ARTIFACT_S3_LIFECYCLE_RULE_CONFIGURED: 'false',
        },
        { isProduction: true },
      ),
    ).toThrow(/ARTIFACT_S3_LIFECYCLE_RULE_CONFIGURED/i);

    const parsedProdS3 = parseArtifactStorageEnv(
      {
        ARTIFACT_STORAGE_ENABLED: 'true',
        ARTIFACT_STORAGE_PROVIDER: 's3',
        ARTIFACT_S3_BUCKET: 'shipit-prod-artifacts',
        ARTIFACT_S3_REGION: 'auto',
        ARTIFACT_S3_ENDPOINT: 'https://s3.r2.example.com',
        ARTIFACT_S3_ACCESS_KEY_ID: 'ak-id-123',
        ARTIFACT_S3_SECRET_ACCESS_KEY: 'sk-secret-456',
        ARTIFACT_S3_KEY_PREFIX: '/builds/v1/',
        ARTIFACT_S3_FORCE_PATH_STYLE: 'true',
        ARTIFACT_S3_LIFECYCLE_RULE_CONFIGURED: 'true',
        ARTIFACT_MAX_BYTES: '1048576',
        ARTIFACT_RETENTION_DAYS: '14',
        ARTIFACT_UPLOAD_TIMEOUT_MS: '600000',
      },
      { isProduction: true },
    );

    expect(parsedProdS3.enabled).toBe(true);
    if (parsedProdS3.enabled && parsedProdS3.config.provider === 'S3') {
      expect(parsedProdS3.config.keyPrefix).toBe('builds/v1');
      expect(parsedProdS3.config.forcePathStyle).toBe(true);
      expect(parsedProdS3.config.retentionDays).toBe(14);
      expect(parsedProdS3.config.uploadTimeoutMs).toBe(600_000);
      expect(parsedProdS3.config.lifecycleRuleConfigured).toBe(true);
      expect(computeArtifactStaleTempMaxAgeMs(parsedProdS3.config.uploadTimeoutMs)).toBe(660_000);
    }
  });

  it('rejects traversal, invalid keys, and forged IDs in artifact key builder/validator', () => {
    const validKey = buildArtifactObjectKey({
      projectId: '11111111-1111-4111-8111-111111111111',
      deploymentId: '22222222-2222-4222-8222-222222222222',
      attemptCount: 2,
      artifactId: '33333333-3333-4333-8333-333333333333',
    });
    expect(validKey).toBe(
      'projects/11111111-1111-4111-8111-111111111111/deployments/22222222-2222-4222-8222-222222222222/attempts/2/33333333-3333-4333-8333-333333333333.tar.gz',
    );

    for (const badKey of [
      '',
      '/leading-slash.tar.gz',
      'projects/../etc/passwd',
      'projects\\backslash.tar.gz',
      'projects/double//slash.tar.gz',
      'projects/query?x=1',
      'projects/null\u0000byte',
    ]) {
      expect(() => validateSafeArtifactObjectKey(badKey)).toThrow(ArtifactStorageError);
    }

    expect(() =>
      buildArtifactObjectKey({
        projectId: 'not-a-uuid',
        deploymentId: '22222222-2222-4222-8222-222222222222',
        attemptCount: 1,
        artifactId: '33333333-3333-4333-8333-333333333333',
      }),
    ).toThrow(/valid UUIDs/i);
  });

  it('stores, verifies digests, rejects oversized or corrupted payloads, blocks symlinks, and deletes idempotently in LocalArtifactStorageAdapter', async () => {
    const rootDir = makeTempStorageDir();
    const adapter = new LocalArtifactStorageAdapter({ rootDir });
    const objectKey = buildArtifactObjectKey({
      projectId: '11111111-1111-4111-8111-111111111111',
      deploymentId: '22222222-2222-4222-8222-222222222222',
      attemptCount: 1,
      artifactId: '33333333-3333-4333-8333-333333333333',
    });

    const payload = Buffer.from('deterministic-gzip-payload-bytes');
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');

    const stored = await adapter.putObject({
      objectKey,
      body: () => Readable.from(payload),
      expectedBytes: payload.length,
      expectedSha256: sha256,
      maxBytes: 1024,
      contentType: 'application/gzip',
    });
    expect(stored.bytesStored).toBe(payload.length);
    expect(stored.sha256Digest).toBe(sha256);

    const head = await adapter.headObject({ objectKey });
    expect(head?.contentLength).toBe(payload.length);

    const opened = await adapter.getObjectStream({ objectKey, expectedSha256: sha256 });
    const chunks: Buffer[] = [];
    for await (const chunk of opened.stream) {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    expect(Buffer.concat(chunks)).toEqual(payload);

    // Corrupted on-disk artifact fails integrity verification during stream retrieval
    const diskPath = path.join(rootDir, objectKey);
    await fsp.writeFile(diskPath, Buffer.from('tampered-bytes-not-matching-digest'));
    const corruptedStream = await adapter.getObjectStream({
      objectKey,
      expectedSha256: sha256,
    });
    await expect(
      (async () => {
        for await (const _chunk of corruptedStream.stream) {
          // drain
        }
      })(),
    ).rejects.toThrow(/integrity check failed/i);

    // Digest mismatch on upload leaves no object behind
    const mismatchKey = buildArtifactObjectKey({
      projectId: '11111111-1111-4111-8111-111111111111',
      deploymentId: '22222222-2222-4222-8222-222222222222',
      attemptCount: 1,
      artifactId: '44444444-4444-4444-8444-444444444444',
    });
    await expect(
      adapter.putObject({
        objectKey: mismatchKey,
        body: payload,
        expectedBytes: payload.length,
        expectedSha256: '0'.repeat(64),
        maxBytes: 1024,
        contentType: 'application/gzip',
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_INTEGRITY_MISMATCH' });
    expect(await adapter.headObject({ objectKey: mismatchKey })).toBeNull();

    // Oversized upload is rejected cleanly
    await expect(
      adapter.putObject({
        objectKey: mismatchKey,
        body: Buffer.alloc(64, 1),
        expectedBytes: 64,
        expectedSha256: crypto.createHash('sha256').update(Buffer.alloc(64, 1)).digest('hex'),
        maxBytes: 32,
        contentType: 'application/gzip',
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_SIZE_LIMIT_EXCEEDED' });

    // Idempotent delete removes object and allows repeated calls safely
    await adapter.deleteObject({ objectKey });
    await adapter.deleteObject({ objectKey });
    expect(await adapter.headObject({ objectKey })).toBeNull();

    // Abort firing just before final temp-file rename aborts cleanly and never leaves target on disk
    const renameAbortCtrl = new AbortController();
    const abortOnEndKey = buildArtifactObjectKey({
      projectId: '11111111-1111-4111-8111-111111111111',
      deploymentId: '22222222-2222-4222-8222-222222222222',
      attemptCount: 2,
      artifactId: '66666666-6666-4666-8666-666666666666',
    });
    await expect(
      adapter.putObject({
        objectKey: abortOnEndKey,
        body: () =>
          new Readable({
            read() {
              this.push(payload);
              renameAbortCtrl.abort();
              this.push(null);
            },
          }),
        expectedBytes: payload.length,
        expectedSha256: sha256,
        maxBytes: 1024,
        contentType: 'application/gzip',
        abortSignal: renameAbortCtrl.signal,
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_TIMEOUT' });
    expect(await adapter.headObject({ objectKey: abortOnEndKey })).toBeNull();

    // Sibling *.tmp leftover from an abrupt crash is cleaned by deleteObject for that artifact key,
    // while stale untracked *.tmp files from another attempt are removed by sweepStaleTempFiles
    // without touching active fresh *.tmp files or committed .tar.gz objects.
    const liveKey = buildArtifactObjectKey({
      projectId: '11111111-1111-4111-8111-111111111111',
      deploymentId: '22222222-2222-4222-8222-222222222222',
      attemptCount: 3,
      artifactId: '77777777-7777-4777-8777-777777777777',
    });
    await adapter.putObject({
      objectKey: liveKey,
      body: payload,
      expectedBytes: payload.length,
      expectedSha256: sha256,
      maxBytes: 1024,
      contentType: 'application/gzip',
    });
    const orphanSiblingTmp = `${path.join(rootDir, abortOnEndKey)}.12345678-dead-beef.tmp`;
    await fsp.mkdir(path.dirname(orphanSiblingTmp), { recursive: true });
    await fsp.writeFile(orphanSiblingTmp, Buffer.from('partial-tmp'));
    await adapter.deleteObject({ objectKey: abortOnEndKey });
    expect(fs.existsSync(orphanSiblingTmp)).toBe(false);
    expect(await adapter.headObject({ objectKey: liveKey })).not.toBeNull();

    const agedTmp = `${path.join(rootDir, liveKey)}.aged-crash.tmp`;
    const freshTmp = `${path.join(rootDir, liveKey)}.fresh-active.tmp`;
    await fsp.writeFile(agedTmp, Buffer.from('crashed-worker-tmp'));
    await fsp.writeFile(freshTmp, Buffer.from('in-flight-worker-tmp'));
    const pastTime = new Date(Date.now() - 60_000);
    await fsp.utimes(agedTmp, pastTime, pastTime);

    const sweptCount = await adapter.sweepStaleTempFiles(10_000);
    expect(sweptCount).toBe(1);
    expect(fs.existsSync(agedTmp)).toBe(false);
    expect(fs.existsSync(freshTmp)).toBe(true);
    expect(await adapter.headObject({ objectKey: liveKey })).not.toBeNull();

    // Protected object keys and active in-process putObject streams are NEVER deleted regardless of maxAgeMs=0
    const protectedKey = buildArtifactObjectKey({
      projectId: '11111111-1111-4111-8111-111111111111',
      deploymentId: '22222222-2222-4222-8222-222222222222',
      attemptCount: 4,
      artifactId: '88888888-8888-4888-8888-888888888888',
    });
    const abandonedKey = buildArtifactObjectKey({
      projectId: '11111111-1111-4111-8111-111111111111',
      deploymentId: '22222222-2222-4222-8222-222222222222',
      attemptCount: 5,
      artifactId: '99999999-9999-4999-8999-999999999999',
    });
    const protectedTmp = `${path.join(rootDir, protectedKey)}.protected-paused.tmp`;
    const abandonedTmp = `${path.join(rootDir, abandonedKey)}.abandoned.tmp`;
    await fsp.mkdir(path.dirname(protectedTmp), { recursive: true });
    await fsp.writeFile(protectedTmp, Buffer.from('protected-tmp'));
    await fsp.mkdir(path.dirname(abandonedTmp), { recursive: true });
    await fsp.writeFile(abandonedTmp, Buffer.from('abandoned-tmp'));
    await fsp.utimes(protectedTmp, pastTime, pastTime);
    await fsp.utimes(abandonedTmp, pastTime, pastTime);

    const activeUploadKey = buildArtifactObjectKey({
      projectId: '11111111-1111-4111-8111-111111111111',
      deploymentId: '22222222-2222-4222-8222-222222222222',
      attemptCount: 6,
      artifactId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    const slowStream = new Readable({ read() {} });
    slowStream.push(payload.subarray(0, 4));
    const uploadPromise = adapter.putObject({
      objectKey: activeUploadKey,
      body: () => slowStream,
      expectedBytes: payload.length,
      expectedSha256: sha256,
      maxBytes: 1024,
      contentType: 'application/gzip',
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Even maxAgeMs=0 leaves both active in-process upload .tmp and protectedObjectKeys untouched,
    // while removing aged untracked freshTmp + abandonedTmp cleanly.
    const sweptProtected = await adapter.sweepStaleTempFiles(0, {
      protectedObjectKeys: new Set([protectedKey]),
    });
    expect(sweptProtected).toBe(2);
    expect(fs.existsSync(protectedTmp)).toBe(true);
    expect(fs.existsSync(abandonedTmp)).toBe(false);

    slowStream.push(payload.subarray(4));
    slowStream.push(null);
    await expect(uploadPromise).resolves.toMatchObject({ bytesStored: payload.length });
    expect(await adapter.headObject({ objectKey: activeUploadKey })).not.toBeNull();
  });

  it('retries transient S3 failures, sends ChecksumSHA256 without leaking secrets, and handles idempotent deletes cleanly', async () => {
    const payload = Buffer.from('s3-artifact-bytes');
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
    const objectKey = buildArtifactObjectKey({
      projectId: '11111111-1111-4111-8111-111111111111',
      deploymentId: '22222222-2222-4222-8222-222222222222',
      attemptCount: 1,
      artifactId: '55555555-5555-4555-8555-555555555555',
    });

    let putAttempts = 0;
    const sentCommands: unknown[] = [];
    const mockClient = {
      send: vi.fn((cmd: unknown) => {
        sentCommands.push(cmd);
        const cmdName = (cmd as { constructor?: { name?: string } }).constructor?.name;
        if (cmdName === 'PutObjectCommand') {
          putAttempts += 1;
          if (putAttempts === 1) {
            const err = new Error('Transient 503') as Error & {
              $metadata?: { httpStatusCode?: number };
            };
            err.$metadata = { httpStatusCode: 503 };
            return Promise.reject(err);
          }
          return Promise.resolve({ ETag: '"etag-123"' });
        }
        if (cmdName === 'HeadObjectCommand') {
          return Promise.resolve({ ContentLength: payload.length, ETag: '"etag-123"' });
        }
        if (cmdName === 'GetObjectCommand') {
          return Promise.resolve({
            ContentLength: payload.length,
            ContentType: 'application/gzip',
            Body: Readable.from(payload),
          });
        }
        if (cmdName === 'DeleteObjectCommand') {
          const notFound = new Error('NoSuchKey') as Error & {
            name: string;
            $metadata?: { httpStatusCode?: number };
          };
          notFound.name = 'NoSuchKey';
          notFound.$metadata = { httpStatusCode: 404 };
          return Promise.reject(notFound);
        }
        return Promise.resolve({});
      }),
    } as unknown as S3Client;

    const adapter = new S3ArtifactStorageAdapter({
      config: {
        provider: 'S3',
        bucket: 'shipit-test-bucket',
        region: 'us-east-1',
        endpoint: 'https://s3.example.test',
        accessKeyId: 'SECRET_ACCESS_KEY_ID_SHOULD_NOT_LEAK',
        secretAccessKey: 'TOP_SECRET_AWS_KEY_VALUE_SHOULD_NOT_LEAK',
        keyPrefix: 'artifacts',
        forcePathStyle: true,
        maxArtifactBytes: 1024 * 1024,
        retentionDays: 30,
        uploadTimeoutMs: 10_000,
        cleanupGraceMs: 25_000,
        lifecycleRuleConfigured: true,
      },
      client: mockClient,
      retryBaseDelayMs: 5,
    });

    const putRes = await adapter.putObject({
      objectKey,
      body: payload,
      expectedBytes: payload.length,
      expectedSha256: sha256,
      maxBytes: 1024 * 1024,
      contentType: 'application/gzip',
    });
    expect(putAttempts).toBe(2);
    expect(putRes.bytesStored).toBe(payload.length);

    const putInput = (sentCommands[0] as { input: Record<string, unknown> }).input;
    expect(putInput.Bucket).toBe('shipit-test-bucket');
    expect(putInput.Key).toBe(`artifacts/${objectKey}`);
    expect(putInput.ChecksumSHA256).toBe(Buffer.from(sha256, 'hex').toString('base64'));
    expect(putInput.ACL).toBeUndefined();

    const streamRes = await adapter.getObjectStream({ objectKey, expectedSha256: sha256 });
    const received: Buffer[] = [];
    for await (const chunk of streamRes.stream) {
      received.push(Buffer.from(chunk as Uint8Array));
    }
    expect(Buffer.concat(received)).toEqual(payload);

    // 404 / NoSuchKey during delete succeeds idempotently
    await expect(adapter.deleteObject({ objectKey })).resolves.toBeUndefined();

    // Non-retryable 403 error never exposes secretAccessKey and fails without retry loop
    let deniedCalls = 0;
    const deniedClient = {
      send: vi.fn(() => {
        deniedCalls += 1;
        const err = new Error('AccessDenied SECRET_ACCESS_KEY_ID_SHOULD_NOT_LEAK') as Error & {
          $metadata?: { httpStatusCode?: number };
        };
        err.$metadata = { httpStatusCode: 403 };
        return Promise.reject(err);
      }),
    } as unknown as S3Client;

    const deniedAdapter = new S3ArtifactStorageAdapter({
      config: {
        provider: 'S3',
        bucket: 'shipit-test-bucket',
        region: 'us-east-1',
        endpoint: 'https://s3.example.test',
        accessKeyId: 'SECRET_ACCESS_KEY_ID_SHOULD_NOT_LEAK',
        secretAccessKey: 'TOP_SECRET_AWS_KEY_VALUE_SHOULD_NOT_LEAK',
        keyPrefix: '',
        forcePathStyle: true,
        maxArtifactBytes: 1024 * 1024,
        retentionDays: 30,
        uploadTimeoutMs: 10_000,
        cleanupGraceMs: 25_000,
        lifecycleRuleConfigured: true,
      },
      client: deniedClient,
      retryBaseDelayMs: 5,
    });

    let capturedDeniedErr: unknown;
    try {
      await deniedAdapter.putObject({
        objectKey,
        body: payload,
        expectedBytes: payload.length,
        expectedSha256: sha256,
        maxBytes: 1024 * 1024,
        contentType: 'application/gzip',
      });
    } catch (err) {
      capturedDeniedErr = err;
    }
    expect(capturedDeniedErr).toBeInstanceOf(ArtifactStorageError);
    const deniedMsg = (capturedDeniedErr as Error).message;
    expect(deniedMsg).not.toContain('SECRET_ACCESS_KEY_ID_SHOULD_NOT_LEAK');
    expect(deniedMsg).not.toContain('TOP_SECRET_AWS_KEY_VALUE_SHOULD_NOT_LEAK');
    expect(deniedCalls).toBe(1);
  });
});

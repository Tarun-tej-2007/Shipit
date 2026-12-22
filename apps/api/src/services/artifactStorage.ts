import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import type { ArtifactStorageProviderType } from '@shipit/shared';
import {
  type ArtifactStorageConfig,
  type ArtifactStorageEnv,
  DEFAULT_ARTIFACT_STALE_TEMP_MAX_AGE_MS,
  type LocalArtifactStorageConfig,
  type S3ArtifactStorageConfig,
} from '../config/artifactStorage.js';
import { logger } from '../config/logger.js';

export type ArtifactStorageErrorCode =
  | 'ARTIFACT_INVALID_KEY'
  | 'ARTIFACT_SIZE_LIMIT_EXCEEDED'
  | 'ARTIFACT_INTEGRITY_MISMATCH'
  | 'ARTIFACT_NOT_FOUND'
  | 'ARTIFACT_TIMEOUT'
  | 'ARTIFACT_STORAGE_UNAVAILABLE'
  | 'ARTIFACT_STORAGE_CONFIG_ERROR';

export class ArtifactStorageError extends Error {
  public readonly code: ArtifactStorageErrorCode;
  public readonly retryable: boolean;

  constructor(code: ArtifactStorageErrorCode, message: string, retryable = false) {
    super(message);
    this.name = 'ArtifactStorageError';
    this.code = code;
    this.retryable = retryable;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const SAFE_OBJECT_KEY_PATTERN = /^[A-Za-z0-9._/-]{1,512}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export function validateSafeArtifactObjectKey(objectKey: string): string {
  if (
    typeof objectKey !== 'string' ||
    objectKey.length === 0 ||
    objectKey.length > 512 ||
    CONTROL_CHAR_PATTERN.test(objectKey) ||
    objectKey.startsWith('/') ||
    objectKey.endsWith('/') ||
    objectKey.includes('\\') ||
    objectKey.includes('//') ||
    objectKey.includes('?') ||
    objectKey.includes('#') ||
    !SAFE_OBJECT_KEY_PATTERN.test(objectKey)
  ) {
    throw new ArtifactStorageError('ARTIFACT_INVALID_KEY', 'Artifact storage key is invalid');
  }

  const segments = objectKey.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new ArtifactStorageError('ARTIFACT_INVALID_KEY', 'Artifact storage key contains unsafe segments');
    }
  }

  return objectKey;
}

export function buildArtifactObjectKey(params: {
  readonly projectId: string;
  readonly deploymentId: string;
  readonly attemptCount: number;
  readonly artifactId: string;
}): string {
  if (
    !UUID_PATTERN.test(params.projectId) ||
    !UUID_PATTERN.test(params.deploymentId) ||
    !UUID_PATTERN.test(params.artifactId)
  ) {
    throw new ArtifactStorageError(
      'ARTIFACT_INVALID_KEY',
      'Artifact key identifiers must be valid UUIDs',
    );
  }
  if (!Number.isInteger(params.attemptCount) || params.attemptCount <= 0) {
    throw new ArtifactStorageError(
      'ARTIFACT_INVALID_KEY',
      'Artifact attemptCount must be a positive integer',
    );
  }

  const key = [
    'projects',
    params.projectId.toLowerCase(),
    'deployments',
    params.deploymentId.toLowerCase(),
    'attempts',
    String(params.attemptCount),
    `${params.artifactId.toLowerCase()}.tar.gz`,
  ].join('/');
  return validateSafeArtifactObjectKey(key);
}

export interface PutArtifactObjectParams {
  readonly objectKey: string;
  readonly body: Buffer | (() => Readable);
  readonly expectedBytes: number;
  readonly expectedSha256: string;
  readonly maxBytes: number;
  readonly contentType: string;
  readonly abortSignal?: AbortSignal;
}

export interface PutArtifactObjectResult {
  readonly bytesStored: number;
  readonly sha256Digest: string;
  readonly etag: string | null;
}

export interface GetArtifactObjectParams {
  readonly objectKey: string;
  readonly expectedSha256?: string;
  readonly abortSignal?: AbortSignal;
}

export interface ArtifactObjectStreamResult {
  readonly stream: Readable;
  readonly contentLength: number | null;
  readonly contentType: string | null;
  readonly etag: string | null;
}

export interface ArtifactHeadResult {
  readonly contentLength: number;
  readonly etag: string | null;
}

export interface DeleteArtifactObjectParams {
  readonly objectKey: string;
  readonly abortSignal?: AbortSignal;
}

export interface ArtifactStorageProvider {
  readonly providerName: ArtifactStorageProviderType;
  putObject(params: PutArtifactObjectParams): Promise<PutArtifactObjectResult>;
  headObject(params: { readonly objectKey: string; readonly abortSignal?: AbortSignal }): Promise<ArtifactHeadResult | null>;
  getObjectStream(params: GetArtifactObjectParams): Promise<ArtifactObjectStreamResult>;
  deleteObject(params: DeleteArtifactObjectParams): Promise<void>;
}

function validatePutParams(params: PutArtifactObjectParams): void {
  validateSafeArtifactObjectKey(params.objectKey);
  if (!Number.isInteger(params.expectedBytes) || params.expectedBytes <= 0) {
    throw new ArtifactStorageError('ARTIFACT_INTEGRITY_MISMATCH', 'Artifact byte count must be > 0');
  }
  if (params.expectedBytes > params.maxBytes) {
    throw new ArtifactStorageError(
      'ARTIFACT_SIZE_LIMIT_EXCEEDED',
      `Artifact exceeds maximum configured size (${params.maxBytes} bytes)`,
    );
  }
  if (!SHA256_HEX_PATTERN.test(params.expectedSha256)) {
    throw new ArtifactStorageError('ARTIFACT_INTEGRITY_MISMATCH', 'Artifact SHA-256 digest is invalid');
  }
}

function createInputStream(body: Buffer | (() => Readable)): Readable {
  return Buffer.isBuffer(body) ? Readable.from(body) : body();
}

function sleepWithAbort(ms: number, abortSignal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(new ArtifactStorageError('ARTIFACT_TIMEOUT', 'Artifact operation aborted'));
      return;
    }
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ArtifactStorageError('ARTIFACT_TIMEOUT', 'Artifact operation aborted'));
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  const code = (err as { code?: unknown }).code;
  return name === 'AbortError' || code === 'ABORT_ERR';
}

function isS3NotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  const metadata = (err as { $metadata?: { httpStatusCode?: unknown } }).$metadata;
  return (
    name === 'NotFound' ||
    name === 'NoSuchKey' ||
    metadata?.httpStatusCode === 404
  );
}

function isRetryableS3Error(err: unknown): boolean {
  if (err instanceof ArtifactStorageError) {
    return err.retryable;
  }
  if (isAbortLikeError(err) || isS3NotFoundError(err)) {
    return false;
  }
  if (!err || typeof err !== 'object') {
    return false;
  }
  const status = (err as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode;
  if (typeof status === 'number') {
    return status === 429 || status >= 500;
  }
  const code = (err as { code?: unknown }).code;
  const name = (err as { name?: unknown }).name;
  return (
    name === 'TimeoutError' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'EAI_AGAIN' ||
    code === 'EPIPE' ||
    code === 'ENOTFOUND'
  );
}

async function withTransientRetries<T>(
  operationName: string,
  fn: () => Promise<T>,
  options: { readonly maxAttempts?: number; readonly baseDelayMs?: number; readonly abortSignal?: AbortSignal } = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 100;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.abortSignal?.aborted) {
      throw new ArtifactStorageError('ARTIFACT_TIMEOUT', `Artifact ${operationName} aborted`);
    }
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt === maxAttempts || !isRetryableS3Error(err) || options.abortSignal?.aborted) {
        throw err;
      }
      const jitter = crypto.randomInt(0, Math.max(10, Math.floor(baseDelayMs / 2)));
      const backoff = baseDelayMs * 2 ** (attempt - 1) + jitter;
      await sleepWithAbort(backoff, options.abortSignal);
    }
  }
  throw lastError;
}

export function createIntegrityVerifyingStream(params: {
  readonly source: Readable;
  readonly expectedSha256?: string;
}): Readable {
  const hash = crypto.createHash('sha256');
  const verifier = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      if (params.expectedSha256) {
        const actual = hash.digest('hex');
        if (actual !== params.expectedSha256) {
          callback(
            new ArtifactStorageError(
              'ARTIFACT_INTEGRITY_MISMATCH',
              'Artifact integrity check failed during stream retrieval',
            ),
          );
          return;
        }
      }
      callback();
    },
  });

  params.source.on('error', (err) => {
    verifier.destroy(err);
  });

  return params.source.pipe(verifier);
}

export interface SweepStaleTempFilesOptions {
  readonly protectedObjectKeys?: ReadonlySet<string>;
}

/**
 * Explicitly configured local filesystem adapter for development and test environments.
 * Never permitted in production (`parseArtifactStorageEnv` rejects `local` in production).
 */
export class LocalArtifactStorageAdapter implements ArtifactStorageProvider {
  public readonly providerName = 'LOCAL' as const;
  private readonly rootDir: string;
  private readonly uploadTimeoutMs: number | undefined;
  private readonly activeTempPaths = new Set<string>();

  constructor(
    config: Pick<LocalArtifactStorageConfig, 'rootDir'> & { readonly uploadTimeoutMs?: number },
  ) {
    this.rootDir = path.resolve(config.rootDir);
    this.uploadTimeoutMs = config.uploadTimeoutMs;
  }

  private extractObjectKeyFromTempPath(fullPath: string): string | null {
    const relPosix = path.relative(this.rootDir, fullPath).split(path.sep).join('/');
    const match = relPosix.match(/^(projects\/.+\.tar\.gz)\.[^/]+\.tmp$/);
    return match ? match[1]! : null;
  }

  private resolveTargetPath(objectKey: string): string {
    const cleanKey = validateSafeArtifactObjectKey(objectKey);
    const resolved = path.resolve(this.rootDir, cleanKey);
    if (resolved !== this.rootDir && !resolved.startsWith(this.rootDir + path.sep)) {
      throw new ArtifactStorageError(
        'ARTIFACT_INVALID_KEY',
        'Resolved artifact path escapes configured storage root',
      );
    }
    return resolved;
  }

  private async ensureNoSymlinksOnPath(targetPath: string): Promise<void> {
    const relative = path.relative(this.rootDir, targetPath);
    const segments = relative.split(path.sep).filter((s) => s.length > 0);
    let current = this.rootDir;
    if (fs.existsSync(current)) {
      const rootStat = await fsp.lstat(current);
      if (rootStat.isSymbolicLink()) {
        throw new ArtifactStorageError(
          'ARTIFACT_INVALID_KEY',
          'Artifact storage root cannot be a symbolic link',
        );
      }
    }
    for (const seg of segments) {
      current = path.join(current, seg);
      try {
        const stat = await fsp.lstat(current);
        if (stat.isSymbolicLink()) {
          throw new ArtifactStorageError(
            'ARTIFACT_INVALID_KEY',
            'Symbolic links are forbidden inside artifact storage directory',
          );
        }
      } catch (err) {
        if ((err as { code?: unknown }).code === 'ENOENT') {
          break;
        }
        throw err;
      }
    }
  }

  public async putObject(params: PutArtifactObjectParams): Promise<PutArtifactObjectResult> {
    validatePutParams(params);
    const targetPath = this.resolveTargetPath(params.objectKey);
    await this.ensureNoSymlinksOnPath(targetPath);
    const dirPath = path.dirname(targetPath);
    await fsp.mkdir(dirPath, { recursive: true });

    const tempPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
    const hash = crypto.createHash('sha256');
    let bytesWritten = 0;
    const timeoutSignal =
      this.uploadTimeoutMs !== undefined ? AbortSignal.timeout(this.uploadTimeoutMs) : undefined;
    const effectiveSignal =
      params.abortSignal && timeoutSignal
        ? AbortSignal.any([params.abortSignal, timeoutSignal])
        : (params.abortSignal ?? timeoutSignal);

    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytesWritten += chunk.length;
        if (bytesWritten > params.maxBytes) {
          callback(
            new ArtifactStorageError(
              'ARTIFACT_SIZE_LIMIT_EXCEEDED',
              `Artifact stream exceeds maximum size (${params.maxBytes} bytes)`,
            ),
          );
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });

    this.activeTempPaths.add(tempPath);
    try {
      const writeStream = fs.createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
      await pipeline(createInputStream(params.body), meter, writeStream, {
        signal: effectiveSignal,
      });

      const actualSha256 = hash.digest('hex');
      if (bytesWritten !== params.expectedBytes || actualSha256 !== params.expectedSha256) {
        throw new ArtifactStorageError(
          'ARTIFACT_INTEGRITY_MISMATCH',
          'Uploaded artifact size or SHA-256 digest did not match validated build output',
        );
      }

      if (effectiveSignal?.aborted) {
        throw new ArtifactStorageError('ARTIFACT_TIMEOUT', 'Artifact upload was aborted before commit');
      }

      await fsp.rename(tempPath, targetPath);
      return {
        bytesStored: bytesWritten,
        sha256Digest: actualSha256,
        etag: actualSha256,
      };
    } catch (err) {
      await fsp.unlink(tempPath).catch(() => undefined);
      if (err instanceof ArtifactStorageError) {
        throw err;
      }
      if (isAbortLikeError(err)) {
        throw new ArtifactStorageError('ARTIFACT_TIMEOUT', 'Artifact upload was aborted');
      }
      throw new ArtifactStorageError(
        'ARTIFACT_STORAGE_UNAVAILABLE',
        'Failed persisting build artifact to local storage',
        true,
      );
    } finally {
      this.activeTempPaths.delete(tempPath);
    }
  }

  public async headObject(params: {
    readonly objectKey: string;
    readonly abortSignal?: AbortSignal;
  }): Promise<ArtifactHeadResult | null> {
    const targetPath = this.resolveTargetPath(params.objectKey);
    await this.ensureNoSymlinksOnPath(targetPath);
    try {
      const stat = await fsp.lstat(targetPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return null;
      }
      return {
        contentLength: stat.size,
        etag: null,
      };
    } catch (err) {
      if ((err as { code?: unknown }).code === 'ENOENT') {
        return null;
      }
      throw new ArtifactStorageError(
        'ARTIFACT_STORAGE_UNAVAILABLE',
        'Failed inspecting artifact in local storage',
        true,
      );
    }
  }

  public async getObjectStream(params: GetArtifactObjectParams): Promise<ArtifactObjectStreamResult> {
    const targetPath = this.resolveTargetPath(params.objectKey);
    await this.ensureNoSymlinksOnPath(targetPath);
    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(targetPath);
    } catch (err) {
      if ((err as { code?: unknown }).code === 'ENOENT') {
        throw new ArtifactStorageError('ARTIFACT_NOT_FOUND', 'Build artifact object does not exist');
      }
      throw new ArtifactStorageError(
        'ARTIFACT_STORAGE_UNAVAILABLE',
        'Failed opening build artifact from local storage',
        true,
      );
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new ArtifactStorageError('ARTIFACT_NOT_FOUND', 'Build artifact object is invalid');
    }

    const rawStream = fs.createReadStream(targetPath);
    const stream = params.expectedSha256
      ? createIntegrityVerifyingStream({ source: rawStream, expectedSha256: params.expectedSha256 })
      : rawStream;

    return {
      stream,
      contentLength: stat.size,
      contentType: 'application/gzip',
      etag: null,
    };
  }

  public async deleteObject(params: DeleteArtifactObjectParams): Promise<void> {
    const targetPath = this.resolveTargetPath(params.objectKey);
    const parentDir = path.dirname(targetPath);
    const targetBase = path.basename(targetPath);

    try {
      const stat = await fsp.lstat(targetPath);
      if (stat.isSymbolicLink()) {
        throw new ArtifactStorageError(
          'ARTIFACT_INVALID_KEY',
          'Symbolic links are forbidden inside artifact storage directory',
        );
      }
      await fsp.unlink(targetPath);
    } catch (err) {
      if (err instanceof ArtifactStorageError) {
        throw err;
      }
      if ((err as { code?: unknown }).code !== 'ENOENT') {
        throw new ArtifactStorageError(
          'ARTIFACT_STORAGE_UNAVAILABLE',
          'Failed deleting artifact from local storage',
          true,
        );
      }
    }

    // Remove any orphaned `<targetBase>.<uuid>.tmp` staging files belonging strictly to this artifact UUID
    try {
      const entries = await fsp.readdir(parentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(`${targetBase}.`) && entry.name.endsWith('.tmp')) {
          const siblingPath = path.join(parentDir, entry.name);
          const sibStat = await fsp.lstat(siblingPath).catch(() => null);
          if (sibStat && !sibStat.isSymbolicLink() && sibStat.isFile()) {
            await fsp.unlink(siblingPath).catch(() => undefined);
          }
        }
      }
      // Best-effort prune empty leaf directories up to storage root without touching populated siblings
      let dirCursor = parentDir;
      while (dirCursor !== this.rootDir && dirCursor.startsWith(this.rootDir + path.sep)) {
        const remaining = await fsp.readdir(dirCursor).catch(() => ['keep']);
        if (remaining.length > 0) {
          break;
        }
        await fsp.rmdir(dirCursor).catch(() => undefined);
        dirCursor = path.dirname(dirCursor);
      }
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'ENOENT') {
        // Non-fatal: periodic temp-file sweep recovers leftover siblings
      }
    }
  }

  /**
   * Removes orphaned `*.tmp` staging files older than `maxAgeMs` across `rootDir`
   * left behind by abrupt worker termination during streaming uploads. Never follows symlinks,
   * never deletes committed `.tar.gz` artifacts, never deletes active in-process `.tmp` handles,
   * and never deletes `.tmp` files matching `protectedObjectKeys` (active leased uploads).
   */
  public async sweepStaleTempFiles(
    maxAgeMs = DEFAULT_ARTIFACT_STALE_TEMP_MAX_AGE_MS,
    options: SweepStaleTempFilesOptions = {},
  ): Promise<number> {
    if (!fs.existsSync(this.rootDir)) {
      return 0;
    }
    const cutoffMs = Date.now() - Math.max(0, Math.trunc(maxAgeMs));
    const protectedObjectKeys = options.protectedObjectKeys;
    let removed = 0;

    const walk = async (dir: string): Promise<void> => {
      const stat = await fsp.lstat(dir).catch(() => null);
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
        return;
      }
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          continue;
        }
        if (entry.isDirectory()) {
          await walk(fullPath);
          const remaining = await fsp.readdir(fullPath).catch(() => ['keep']);
          if (remaining.length === 0 && fullPath !== this.rootDir) {
            await fsp.rmdir(fullPath).catch(() => undefined);
          }
          continue;
        }
        if (entry.isFile() && entry.name.endsWith('.tmp')) {
          if (this.activeTempPaths.has(fullPath)) {
            continue;
          }
          if (protectedObjectKeys && protectedObjectKeys.size > 0) {
            const candidateKey = this.extractObjectKeyFromTempPath(fullPath);
            if (candidateKey && protectedObjectKeys.has(candidateKey)) {
              continue;
            }
          }
          const fileStat = await fsp.lstat(fullPath).catch(() => null);
          if (fileStat && !fileStat.isSymbolicLink() && fileStat.isFile() && fileStat.mtimeMs <= cutoffMs) {
            await fsp.unlink(fullPath).then(() => {
              removed += 1;
            }).catch(() => undefined);
          }
        }
      }
    };

    await walk(this.rootDir);
    return removed;
  }
}

export interface S3ArtifactStorageAdapterOptions {
  readonly config: S3ArtifactStorageConfig;
  readonly client?: S3Client;
  readonly retryBaseDelayMs?: number;
}

/**
 * S3-compatible private object storage adapter supporting AWS S3, Cloudflare R2,
 * MinIO, and compliant S3 APIs via `@aws-sdk/client-s3`.
 */
export class S3ArtifactStorageAdapter implements ArtifactStorageProvider {
  public readonly providerName = 'S3' as const;
  private readonly config: S3ArtifactStorageConfig;
  private readonly client: S3Client;
  private readonly retryBaseDelayMs: number;

  constructor(options: S3ArtifactStorageAdapterOptions) {
    this.config = options.config;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 150;
    const s3Config: S3ClientConfig = {
      region: this.config.region,
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
      },
      // Disable hidden SDK-level retries so `withTransientRetries` owns all retry attempts
      // under a single `combinedSignal` bound without NxM amplification.
      maxAttempts: 1,
      forcePathStyle: this.config.forcePathStyle,
      ...(this.config.endpoint ? { endpoint: this.config.endpoint } : {}),
    };
    this.client = options.client ?? new S3Client(s3Config);
  }

  private resolveBucketKey(objectKey: string): string {
    const cleanKey = validateSafeArtifactObjectKey(objectKey);
    return this.config.keyPrefix ? `${this.config.keyPrefix}/${cleanKey}` : cleanKey;
  }

  public async putObject(params: PutArtifactObjectParams): Promise<PutArtifactObjectResult> {
    validatePutParams(params);
    const fullKey = this.resolveBucketKey(params.objectKey);
    const checksumBase64 = Buffer.from(params.expectedSha256, 'hex').toString('base64');

    const timeoutSignal = AbortSignal.timeout(this.config.uploadTimeoutMs);
    const combinedSignal = params.abortSignal
      ? AbortSignal.any([params.abortSignal, timeoutSignal])
      : timeoutSignal;

    try {
      const result = await withTransientRetries(
        'putObject',
        async () => {
          let bytesStreamed = 0;
          const hash = crypto.createHash('sha256');
          const meteringBody = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              bytesStreamed += chunk.length;
              if (bytesStreamed > params.maxBytes) {
                callback(
                  new ArtifactStorageError(
                    'ARTIFACT_SIZE_LIMIT_EXCEEDED',
                    `Artifact stream exceeds maximum size (${params.maxBytes} bytes)`,
                  ),
                );
                return;
              }
              hash.update(chunk);
              callback(null, chunk);
            },
          });

          const input = createInputStream(params.body);
          input.on('error', (err) => meteringBody.destroy(err));
          const payloadBody = Buffer.isBuffer(params.body) ? params.body : input.pipe(meteringBody);
          if (Buffer.isBuffer(params.body)) {
            bytesStreamed = params.body.length;
            hash.update(params.body);
          }

          const putRes = await this.client.send(
            new PutObjectCommand({
              Bucket: this.config.bucket,
              Key: fullKey,
              Body: payloadBody,
              ContentLength: params.expectedBytes,
              ContentType: params.contentType,
              ChecksumSHA256: checksumBase64,
            }),
            { abortSignal: combinedSignal },
          );

          const actualSha = hash.digest('hex');
          if (bytesStreamed !== params.expectedBytes || actualSha !== params.expectedSha256) {
            throw new ArtifactStorageError(
              'ARTIFACT_INTEGRITY_MISMATCH',
              'Artifact upload byte count or SHA-256 digest mismatch',
            );
          }

          if (combinedSignal.aborted) {
            throw new ArtifactStorageError('ARTIFACT_TIMEOUT', 'Artifact S3 upload aborted or timed out');
          }

          return {
            bytesStored: bytesStreamed,
            sha256Digest: actualSha,
            etag: putRes.ETag ?? null,
          };
        },
        {
          maxAttempts: 3,
          baseDelayMs: this.retryBaseDelayMs,
          abortSignal: combinedSignal,
        },
      );

      return result;
    } catch (err) {
      if (err instanceof ArtifactStorageError) {
        throw err;
      }
      if (isAbortLikeError(err)) {
        throw new ArtifactStorageError('ARTIFACT_TIMEOUT', 'Artifact S3 upload aborted or timed out');
      }
      logger.warn({ provider: 'S3' }, 'Failed uploading build artifact to S3 storage');
      throw new ArtifactStorageError(
        'ARTIFACT_STORAGE_UNAVAILABLE',
        'Failed uploading build artifact to object storage',
        isRetryableS3Error(err),
      );
    }
  }

  public async headObject(params: {
    readonly objectKey: string;
    readonly abortSignal?: AbortSignal;
  }): Promise<ArtifactHeadResult | null> {
    const fullKey = this.resolveBucketKey(params.objectKey);
    try {
      const head = await withTransientRetries(
        'headObject',
        () =>
          this.client.send(
            new HeadObjectCommand({
              Bucket: this.config.bucket,
              Key: fullKey,
            }),
            params.abortSignal ? { abortSignal: params.abortSignal } : undefined,
          ),
        {
          maxAttempts: 3,
          baseDelayMs: this.retryBaseDelayMs,
          abortSignal: params.abortSignal,
        },
      );

      if (typeof head.ContentLength !== 'number') {
        throw new ArtifactStorageError(
          'ARTIFACT_INTEGRITY_MISMATCH',
          'Object storage head response lacked ContentLength',
        );
      }

      return {
        contentLength: head.ContentLength,
        etag: head.ETag ?? null,
      };
    } catch (err) {
      if (err instanceof ArtifactStorageError) {
        throw err;
      }
      if (isS3NotFoundError(err)) {
        return null;
      }
      if (isAbortLikeError(err)) {
        throw new ArtifactStorageError('ARTIFACT_TIMEOUT', 'Artifact verification timed out');
      }
      logger.warn({ provider: 'S3' }, 'Failed inspecting build artifact in S3 storage');
      throw new ArtifactStorageError(
        'ARTIFACT_STORAGE_UNAVAILABLE',
        'Failed verifying build artifact in object storage',
        isRetryableS3Error(err),
      );
    }
  }

  public async getObjectStream(params: GetArtifactObjectParams): Promise<ArtifactObjectStreamResult> {
    const fullKey = this.resolveBucketKey(params.objectKey);
    try {
      const res = await withTransientRetries(
        'getObject',
        () =>
          this.client.send(
            new GetObjectCommand({
              Bucket: this.config.bucket,
              Key: fullKey,
            }),
            params.abortSignal ? { abortSignal: params.abortSignal } : undefined,
          ),
        {
          maxAttempts: 2,
          baseDelayMs: this.retryBaseDelayMs,
          abortSignal: params.abortSignal,
        },
      );

      if (!res.Body) {
        throw new ArtifactStorageError('ARTIFACT_NOT_FOUND', 'Build artifact stream body was empty');
      }

      let rawStream: Readable;
      if (res.Body instanceof Readable) {
        rawStream = res.Body;
      } else if (typeof (res.Body as { transformToWebStream?: unknown }).transformToWebStream === 'function') {
        const webStream = (res.Body as { transformToWebStream: () => NodeWebReadableStream }).transformToWebStream();
        rawStream = Readable.fromWeb(webStream);
      } else {
        throw new ArtifactStorageError(
          'ARTIFACT_STORAGE_UNAVAILABLE',
          'Unsupported S3 response body stream type',
        );
      }

      const stream = params.expectedSha256
        ? createIntegrityVerifyingStream({ source: rawStream, expectedSha256: params.expectedSha256 })
        : rawStream;

      return {
        stream,
        contentLength: typeof res.ContentLength === 'number' ? res.ContentLength : null,
        contentType: res.ContentType ?? 'application/gzip',
        etag: res.ETag ?? null,
      };
    } catch (err) {
      if (err instanceof ArtifactStorageError) {
        throw err;
      }
      if (isS3NotFoundError(err)) {
        throw new ArtifactStorageError('ARTIFACT_NOT_FOUND', 'Build artifact object does not exist');
      }
      if (isAbortLikeError(err)) {
        throw new ArtifactStorageError('ARTIFACT_TIMEOUT', 'Artifact download timed out');
      }
      logger.warn({ provider: 'S3' }, 'Failed streaming build artifact from S3 storage');
      throw new ArtifactStorageError(
        'ARTIFACT_STORAGE_UNAVAILABLE',
        'Failed retrieving build artifact from object storage',
        true,
      );
    }
  }

  public async deleteObject(params: DeleteArtifactObjectParams): Promise<void> {
    const fullKey = this.resolveBucketKey(params.objectKey);
    try {
      await withTransientRetries(
        'deleteObject',
        () =>
          this.client.send(
            new DeleteObjectCommand({
              Bucket: this.config.bucket,
              Key: fullKey,
            }),
            params.abortSignal ? { abortSignal: params.abortSignal } : undefined,
          ),
        {
          maxAttempts: 3,
          baseDelayMs: this.retryBaseDelayMs,
          abortSignal: params.abortSignal,
        },
      );
    } catch (err) {
      if (isS3NotFoundError(err)) {
        return; // Idempotent delete
      }
      if (err instanceof ArtifactStorageError) {
        throw err;
      }
      if (isAbortLikeError(err)) {
        throw new ArtifactStorageError('ARTIFACT_TIMEOUT', 'Artifact deletion timed out');
      }
      logger.warn({ provider: 'S3' }, 'Failed deleting build artifact from S3 storage');
      throw new ArtifactStorageError(
        'ARTIFACT_STORAGE_UNAVAILABLE',
        'Failed deleting build artifact from object storage',
        true,
      );
    }
  }
}

export function createArtifactStorageProvider(config: ArtifactStorageConfig): ArtifactStorageProvider {
  if (config.provider === 'LOCAL') {
    return new LocalArtifactStorageAdapter(config);
  }
  return new S3ArtifactStorageAdapter({ config });
}

export function resolveConfiguredArtifactStorage(
  storageEnv: ArtifactStorageEnv,
): { readonly config: ArtifactStorageConfig; readonly provider: ArtifactStorageProvider } | null {
  if (!storageEnv.enabled || !storageEnv.config) {
    return null;
  }
  return {
    config: storageEnv.config,
    provider: createArtifactStorageProvider(storageEnv.config),
  };
}

import path from 'node:path';
import { z } from 'zod';

export const ARTIFACT_STORAGE_ENV_KEYS = [
  'ARTIFACT_STORAGE_ENABLED',
  'ARTIFACT_STORAGE_PROVIDER',
  'ARTIFACT_MAX_BYTES',
  'ARTIFACT_RETENTION_DAYS',
  'ARTIFACT_UPLOAD_TIMEOUT_MS',
  'ARTIFACT_LOCAL_DIR',
  'ARTIFACT_S3_BUCKET',
  'ARTIFACT_S3_REGION',
  'ARTIFACT_S3_ENDPOINT',
  'ARTIFACT_S3_ACCESS_KEY_ID',
  'ARTIFACT_S3_SECRET_ACCESS_KEY',
  'ARTIFACT_S3_KEY_PREFIX',
  'ARTIFACT_S3_FORCE_PATH_STYLE',
  'ARTIFACT_S3_LIFECYCLE_RULE_CONFIGURED',
] as const;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const S3_BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const S3_REGION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const S3_PREFIX_PATTERN = /^[A-Za-z0-9._/-]{0,200}$/;

function isValidS3BucketName(bucket: string): boolean {
  return S3_BUCKET_PATTERN.test(bucket) && !bucket.includes('..');
}

export function isValidS3Endpoint(rawEndpoint: string): boolean {
  const endpoint = rawEndpoint.trim();
  if (endpoint.length === 0 || /\s/.test(endpoint)) {
    return false;
  }
  try {
    const parsed = new URL(endpoint);
    if (parsed.username || parsed.password) {
      return false;
    }
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function normalizeS3KeyPrefix(rawPrefix: string | undefined): string {
  if (!rawPrefix) {
    return '';
  }
  const trimmed = rawPrefix.trim().replace(/^\/+|\/+$/g, '');
  if (trimmed.length === 0) {
    return '';
  }
  if (
    CONTROL_CHAR_PATTERN.test(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    !S3_PREFIX_PATTERN.test(trimmed)
  ) {
    throw new Error(
      'Invalid artifact storage configuration:\n  - ARTIFACT_S3_KEY_PREFIX: must be a clean relative path without traversal segments or unsafe characters',
    );
  }
  return trimmed;
}

export const ARTIFACT_UPLOAD_SETTLE_MARGIN_MS = 15_000;
export const DEFAULT_ARTIFACT_UPLOAD_TIMEOUT_MS = 60_000;
export const DEFAULT_ARTIFACT_CLEANUP_GRACE_MS =
  DEFAULT_ARTIFACT_UPLOAD_TIMEOUT_MS + ARTIFACT_UPLOAD_SETTLE_MARGIN_MS;
export const DEFAULT_ARTIFACT_MAX_BACKOFF_MS = 6 * 60 * 60 * 1000; // 6 hours max steady-state verification interval
export const DEFAULT_ARTIFACT_CLEANUP_CLAIM_LEASE_MS = 30_000;
export const DEFAULT_ARTIFACT_STALE_TEMP_MAX_AGE_MS = DEFAULT_ARTIFACT_UPLOAD_TIMEOUT_MS + 60_000;

export function computeArtifactCleanupGraceMs(uploadTimeoutMs: number): number {
  if (!Number.isFinite(uploadTimeoutMs) || uploadTimeoutMs <= 0) {
    return DEFAULT_ARTIFACT_CLEANUP_GRACE_MS;
  }
  return Math.max(1_000, Math.min(900_000, Math.trunc(uploadTimeoutMs) + ARTIFACT_UPLOAD_SETTLE_MARGIN_MS));
}

export function computeArtifactStaleTempMaxAgeMs(uploadTimeoutMs: number): number {
  if (!Number.isFinite(uploadTimeoutMs) || uploadTimeoutMs <= 0) {
    return DEFAULT_ARTIFACT_STALE_TEMP_MAX_AGE_MS;
  }
  // Always exceed ARTIFACT_UPLOAD_TIMEOUT_MS (1_000..600_000 ms) by 60_000 ms -> 61_000..660_000 ms.
  return Math.max(61_000, Math.min(960_000, Math.trunc(uploadTimeoutMs) + 60_000));
}

export interface LocalArtifactStorageConfig {
  readonly provider: 'LOCAL';
  readonly rootDir: string;
  readonly maxArtifactBytes: number;
  readonly retentionDays: number;
  readonly uploadTimeoutMs: number;
  readonly cleanupGraceMs: number;
}

export interface S3ArtifactStorageConfig {
  readonly provider: 'S3';
  readonly bucket: string;
  readonly region: string;
  readonly endpoint: string | null;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly keyPrefix: string;
  readonly forcePathStyle: boolean;
  readonly lifecycleRuleConfigured: boolean;
  readonly maxArtifactBytes: number;
  readonly retentionDays: number;
  readonly uploadTimeoutMs: number;
  readonly cleanupGraceMs: number;
}

export type ArtifactStorageConfig = LocalArtifactStorageConfig | S3ArtifactStorageConfig;

export type ArtifactStorageEnv =
  | Readonly<{ enabled: false; config: null }>
  | Readonly<{ enabled: true; config: ArtifactStorageConfig }>;

const commonStorageSchema = z.object({
  ARTIFACT_STORAGE_PROVIDER: z.enum(['local', 's3'], {
    errorMap: () => ({
      message: 'ARTIFACT_STORAGE_PROVIDER must be explicitly set to "local" or "s3"',
    }),
  }),
  ARTIFACT_MAX_BYTES: z.coerce.number().int().min(1024).max(524_288_000).default(52_428_800),
  ARTIFACT_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  ARTIFACT_UPLOAD_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(60_000),
});

const localStorageSchema = z.object({
  ARTIFACT_LOCAL_DIR: z
    .string({ required_error: 'ARTIFACT_LOCAL_DIR is required when ARTIFACT_STORAGE_PROVIDER=local' })
    .trim()
    .min(1, 'ARTIFACT_LOCAL_DIR cannot be empty')
    .max(512, 'ARTIFACT_LOCAL_DIR is too long')
    .refine((val) => !CONTROL_CHAR_PATTERN.test(val), 'ARTIFACT_LOCAL_DIR contains control characters'),
});

const s3StorageSchema = z.object({
  ARTIFACT_S3_BUCKET: z
    .string({ required_error: 'ARTIFACT_S3_BUCKET is required when ARTIFACT_STORAGE_PROVIDER=s3' })
    .trim()
    .refine(isValidS3BucketName, 'ARTIFACT_S3_BUCKET must be a valid S3 bucket name'),
  ARTIFACT_S3_REGION: z
    .string({ required_error: 'ARTIFACT_S3_REGION is required when ARTIFACT_STORAGE_PROVIDER=s3' })
    .trim()
    .regex(S3_REGION_PATTERN, 'ARTIFACT_S3_REGION must be a valid region identifier'),
  ARTIFACT_S3_ENDPOINT: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : null))
    .refine(
      (v) => v === null || isValidS3Endpoint(v),
      'ARTIFACT_S3_ENDPOINT must be a valid http:// or https:// URL without embedded credentials',
    ),
  ARTIFACT_S3_ACCESS_KEY_ID: z
    .string({
      required_error: 'ARTIFACT_S3_ACCESS_KEY_ID is required when ARTIFACT_STORAGE_PROVIDER=s3',
    })
    .trim()
    .min(1, 'ARTIFACT_S3_ACCESS_KEY_ID cannot be empty')
    .refine(
      (val) => !CONTROL_CHAR_PATTERN.test(val),
      'ARTIFACT_S3_ACCESS_KEY_ID contains invalid characters',
    ),
  ARTIFACT_S3_SECRET_ACCESS_KEY: z
    .string({
      required_error: 'ARTIFACT_S3_SECRET_ACCESS_KEY is required when ARTIFACT_STORAGE_PROVIDER=s3',
    })
    .trim()
    .min(1, 'ARTIFACT_S3_SECRET_ACCESS_KEY cannot be empty')
    .refine(
      (val) => !CONTROL_CHAR_PATTERN.test(val),
      'ARTIFACT_S3_SECRET_ACCESS_KEY contains invalid characters',
    ),
  ARTIFACT_S3_KEY_PREFIX: z.string().optional(),
  ARTIFACT_S3_FORCE_PATH_STYLE: z
    .string()
    .optional()
    .transform((v) => v?.trim() === '1' || v?.trim()?.toLowerCase() === 'true'),
  ARTIFACT_S3_LIFECYCLE_RULE_CONFIGURED: z
    .string()
    .optional()
    .transform((v) => v?.trim() === '1' || v?.trim()?.toLowerCase() === 'true'),
});

export interface ParseArtifactStorageEnvOptions {
  readonly isProduction?: boolean;
}

export function parseArtifactStorageEnv(
  rawEnv: Record<string, string | undefined> = process.env,
  options: ParseArtifactStorageEnvOptions = {},
): ArtifactStorageEnv {
  const rawEnabled = rawEnv.ARTIFACT_STORAGE_ENABLED?.trim().toLowerCase();
  if (rawEnabled !== 'true' && rawEnabled !== '1') {
    return Object.freeze({ enabled: false, config: null });
  }

  const parsedCommon = commonStorageSchema.safeParse(rawEnv);
  if (!parsedCommon.success) {
    const formatted = parsedCommon.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 'artifactStorage'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid artifact storage configuration:\n${formatted}`);
  }

  const common = parsedCommon.data;

  if (common.ARTIFACT_STORAGE_PROVIDER === 'local') {
    if (options.isProduction) {
      throw new Error(
        'Invalid artifact storage configuration:\n  - ARTIFACT_STORAGE_PROVIDER: Local filesystem artifact storage is forbidden in production; configure ARTIFACT_STORAGE_PROVIDER=s3',
      );
    }

    const parsedLocal = localStorageSchema.safeParse(rawEnv);
    if (!parsedLocal.success) {
      const formatted = parsedLocal.error.issues
        .map((issue) => `  - ${issue.path.join('.') || 'local'}: ${issue.message}`)
        .join('\n');
      throw new Error(`Invalid artifact storage configuration:\n${formatted}`);
    }

    const resolvedRoot = path.resolve(parsedLocal.data.ARTIFACT_LOCAL_DIR);
    const parsedPath = path.parse(resolvedRoot);
    if (resolvedRoot === parsedPath.root) {
      throw new Error(
        'Invalid artifact storage configuration:\n  - ARTIFACT_LOCAL_DIR: cannot point directly to filesystem root',
      );
    }

    return Object.freeze({
      enabled: true,
      config: Object.freeze({
        provider: 'LOCAL',
        rootDir: resolvedRoot,
        maxArtifactBytes: common.ARTIFACT_MAX_BYTES,
        retentionDays: common.ARTIFACT_RETENTION_DAYS,
        uploadTimeoutMs: common.ARTIFACT_UPLOAD_TIMEOUT_MS,
        cleanupGraceMs: computeArtifactCleanupGraceMs(common.ARTIFACT_UPLOAD_TIMEOUT_MS),
      }),
    });
  }

  const parsedS3 = s3StorageSchema.safeParse(rawEnv);
  if (!parsedS3.success) {
    const formatted = parsedS3.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 's3'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid artifact storage configuration:\n${formatted}`);
  }

  const s3 = parsedS3.data;
  if (options.isProduction && s3.ARTIFACT_S3_ENDPOINT?.startsWith('http://')) {
    throw new Error(
      'Invalid artifact storage configuration:\n  - ARTIFACT_S3_ENDPOINT: Plaintext http:// S3 endpoint is forbidden in production; use https://',
    );
  }
  if (options.isProduction && !s3.ARTIFACT_S3_LIFECYCLE_RULE_CONFIGURED) {
    throw new Error(
      'Invalid artifact storage configuration:\n  - ARTIFACT_S3_LIFECYCLE_RULE_CONFIGURED: Must be set to true in production as an operator attestation confirming an S3 bucket lifecycle expiration and incomplete-multipart abort policy is configured for the artifact prefix (not queried remotely at startup)',
    );
  }

  const keyPrefix = normalizeS3KeyPrefix(s3.ARTIFACT_S3_KEY_PREFIX);

  return Object.freeze({
    enabled: true,
    config: Object.freeze({
      provider: 'S3',
      bucket: s3.ARTIFACT_S3_BUCKET,
      region: s3.ARTIFACT_S3_REGION,
      endpoint: s3.ARTIFACT_S3_ENDPOINT,
      accessKeyId: s3.ARTIFACT_S3_ACCESS_KEY_ID,
      secretAccessKey: s3.ARTIFACT_S3_SECRET_ACCESS_KEY,
      keyPrefix,
      forcePathStyle: s3.ARTIFACT_S3_FORCE_PATH_STYLE,
      lifecycleRuleConfigured: s3.ARTIFACT_S3_LIFECYCLE_RULE_CONFIGURED,
      maxArtifactBytes: common.ARTIFACT_MAX_BYTES,
      retentionDays: common.ARTIFACT_RETENTION_DAYS,
      uploadTimeoutMs: common.ARTIFACT_UPLOAD_TIMEOUT_MS,
      cleanupGraceMs: computeArtifactCleanupGraceMs(common.ARTIFACT_UPLOAD_TIMEOUT_MS),
    }),
  });
}

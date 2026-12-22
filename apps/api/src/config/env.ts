import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';
import { type ArtifactStorageEnv, parseArtifactStorageEnv } from './artifactStorage.js';
import { type GitHubIntegrationEnv, parseGitHubEnv } from './github.js';
import { type BuildSandboxEnv, parseBuildSandboxEnv } from './sandbox.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Resolves local `.env` paths for both `src/config/env.ts` (tsx dev) and
 * `dist/config/env.js` (compiled production build).
 * Precedence: deployment `process.env` > `apps/api/.env` > monorepo root `.env`.
 */
export function resolveEnvFileCandidates(moduleDir: string = __dirname): readonly string[] {
  const apiEnvPath = path.resolve(moduleDir, '../../.env');
  const rootEnvPath = path.resolve(moduleDir, '../../../../.env');
  return apiEnvPath === rootEnvPath ? [apiEnvPath] : [apiEnvPath, rootEnvPath];
}

export function loadLocalEnvFiles(
  moduleDir: string = __dirname,
  targetEnv: NodeJS.ProcessEnv = process.env,
): string[] {
  const loadedPaths: string[] = [];

  for (const candidatePath of resolveEnvFileCandidates(moduleDir)) {
    if (!fs.existsSync(candidatePath)) {
      continue;
    }

    // `override: false` ensures deployment-supplied environment variables always win
    dotenv.config({
      path: candidatePath,
      processEnv: targetEnv as Record<string, string>,
      override: false,
      quiet: true,
    });
    loadedPaths.push(candidatePath);
  }

  return loadedPaths;
}

loadLocalEnvFiles();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .optional(),
  CORS_ORIGIN: z
    .string()
    .min(1, 'CORS_ORIGIN is required')
    .default('http://localhost:5173'),
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (value) => value.startsWith('postgresql://') || value.startsWith('postgres://'),
      'DATABASE_URL must be a valid PostgreSQL connection string',
    ),
  REDIS_URL: z
    .string()
    .optional()
    .transform((val) => (val && val.trim().length > 0 ? val.trim() : undefined))
    .refine(
      (value) => value === undefined || value.startsWith('redis://') || value.startsWith('rediss://'),
      'REDIS_URL must be a valid redis:// or rediss:// connection string',
    ),
  JWT_ACCESS_SECRET: z
    .string()
    .min(32, 'JWT_ACCESS_SECRET must be at least 32 characters long'),
  JWT_ACCESS_EXPIRES_IN: z.string().min(1).default('15m'),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  BCRYPT_SALT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),
  COOKIE_DOMAIN: z
    .string()
    .optional()
    .transform((val) => (val && val.trim().length > 0 ? val.trim() : undefined)),
});

export interface SecretEncryptionKeyRing {
  readonly configured: boolean;
  readonly activeKeyId: string | null;
  readonly keys: ReadonlyMap<string, Buffer>;
}

const ENCRYPTION_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const HEX_256_BIT_PATTERN = /^[0-9a-fA-F]{64}$/;

function decodeAes256KeyMaterial(rawKey: string, envVarName: string): Buffer {
  const trimmed = rawKey.trim();
  if (HEX_256_BIT_PATTERN.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  // Normalize base64url to standard base64 if needed
  const normalizedBase64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalizedBase64.padEnd(
    normalizedBase64.length + ((4 - (normalizedBase64.length % 4)) % 4),
    '=',
  );
  const decoded = Buffer.from(padded, 'base64');
  if (decoded.length !== 32) {
    throw new Error(
      `Invalid environment configuration:\n  - ${envVarName}: must decode to exactly 32 bytes (64 hex chars or 32-byte base64)`,
    );
  }
  return decoded;
}

export function parseSecretEncryptionEnv(
  rawEnv: Record<string, string | undefined> = process.env,
): SecretEncryptionKeyRing {
  const rawPrimaryKey = rawEnv.ENV_VAR_ENCRYPTION_KEY?.trim();
  const rawKeyId = rawEnv.ENV_VAR_ENCRYPTION_KEY_ID?.trim();
  const rawPreviousKeys = rawEnv.ENV_VAR_ENCRYPTION_PREVIOUS_KEYS?.trim();

  if (!rawPrimaryKey) {
    if (rawPreviousKeys) {
      throw new Error(
        'Invalid environment configuration:\n  - ENV_VAR_ENCRYPTION_KEY: active ENV_VAR_ENCRYPTION_KEY is required when ENV_VAR_ENCRYPTION_PREVIOUS_KEYS is provided',
      );
    }
    return Object.freeze({
      configured: false,
      activeKeyId: null,
      keys: new Map<string, Buffer>(),
    });
  }

  const activeKeyId = rawKeyId && rawKeyId.length > 0 ? rawKeyId : 'v1';
  if (!ENCRYPTION_KEY_ID_PATTERN.test(activeKeyId)) {
    throw new Error(
      'Invalid environment configuration:\n  - ENV_VAR_ENCRYPTION_KEY_ID: must match /^[A-Za-z0-9_-]{1,32}$/',
    );
  }

  const keys = new Map<string, Buffer>();
  keys.set(activeKeyId, decodeAes256KeyMaterial(rawPrimaryKey, 'ENV_VAR_ENCRYPTION_KEY'));

  if (rawPreviousKeys && rawPreviousKeys.length > 0) {
    const entries = rawPreviousKeys
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    for (const entry of entries) {
      const separatorIdx = entry.indexOf(':');
      if (separatorIdx <= 0 || separatorIdx === entry.length - 1) {
        throw new Error(
          'Invalid environment configuration:\n  - ENV_VAR_ENCRYPTION_PREVIOUS_KEYS: each comma-separated entry must use <keyId>:<keyMaterial> format',
        );
      }

      const prevKeyId = entry.slice(0, separatorIdx).trim();
      const prevKeyMaterial = entry.slice(separatorIdx + 1).trim();
      if (!ENCRYPTION_KEY_ID_PATTERN.test(prevKeyId)) {
        throw new Error(
          `Invalid environment configuration:\n  - ENV_VAR_ENCRYPTION_PREVIOUS_KEYS: invalid key ID '${prevKeyId}'`,
        );
      }
      if (keys.has(prevKeyId)) {
        throw new Error(
          `Invalid environment configuration:\n  - ENV_VAR_ENCRYPTION_PREVIOUS_KEYS: duplicate key ID '${prevKeyId}'`,
        );
      }

      keys.set(
        prevKeyId,
        decodeAes256KeyMaterial(prevKeyMaterial, `ENV_VAR_ENCRYPTION_PREVIOUS_KEYS[${prevKeyId}]`),
      );
    }
  }

  return Object.freeze({
    configured: true,
    activeKeyId,
    keys,
  });
}

export type AppEnv = Readonly<
  z.infer<typeof envSchema> & {
    isDevelopment: boolean;
    isProduction: boolean;
    isTest: boolean;
    resolvedLogLevel: string;
    corsOrigins: string[];
    github: GitHubIntegrationEnv;
    secretEncryption: SecretEncryptionKeyRing;
    buildSandbox: BuildSandboxEnv;
    artifactStorage: ArtifactStorageEnv;
  }
>;

export function parseEnv(rawEnv: Record<string, string | undefined> = process.env): AppEnv {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${formatted}`);
  }

  const data = parsed.data;
  const isDevelopment = data.NODE_ENV === 'development';
  const isProduction = data.NODE_ENV === 'production';
  const isTest = data.NODE_ENV === 'test';

  const resolvedLogLevel =
    data.LOG_LEVEL ?? (isProduction ? 'info' : isTest ? 'silent' : 'debug');

  const corsOrigins = data.CORS_ORIGIN.split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  if (corsOrigins.length === 0) {
    throw new Error('CORS_ORIGIN must contain at least one valid origin');
  }

  const github = parseGitHubEnv(rawEnv);
  const secretEncryption = parseSecretEncryptionEnv(rawEnv);
  const buildSandbox = parseBuildSandboxEnv(rawEnv, { isProduction });
  const artifactStorage = parseArtifactStorageEnv(rawEnv, { isProduction });

  if (isProduction && github.enabled && !data.REDIS_URL) {
    throw new Error(
      'Invalid environment configuration:\n  - REDIS_URL: REDIS_URL is required in production when GitHub App integration is enabled',
    );
  }

  return Object.freeze({
    ...data,
    isDevelopment,
    isProduction,
    isTest,
    resolvedLogLevel,
    corsOrigins,
    github,
    secretEncryption,
    buildSandbox,
    artifactStorage,
  });
}

export const env: AppEnv = parseEnv();

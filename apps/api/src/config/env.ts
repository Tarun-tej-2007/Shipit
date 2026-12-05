import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';
import { type GitHubIntegrationEnv, parseGitHubEnv } from './github.js';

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

export type AppEnv = Readonly<
  z.infer<typeof envSchema> & {
    isDevelopment: boolean;
    isProduction: boolean;
    isTest: boolean;
    resolvedLogLevel: string;
    corsOrigins: string[];
    github: GitHubIntegrationEnv;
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
  });
}

export const env: AppEnv = parseEnv();

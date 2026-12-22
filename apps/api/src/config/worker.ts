import { z } from 'zod';
import { redactGitHubSecrets } from '../integrations/github/github.errors.js';
import { type ArtifactStorageEnv, parseArtifactStorageEnv } from './artifactStorage.js';
import { parseEnv } from './env.js';
import { type BuildSandboxEnv, parseBuildSandboxEnv } from './sandbox.js';

export const WORKER_ENV_KEYS = [
  'WORKER_POLL_INTERVAL_MS',
  'WORKER_LEASE_DURATION_MS',
  'WORKER_HEARTBEAT_INTERVAL_MS',
  'WORKER_REDIS_WAKEUP_ENABLED',
] as const;

export const DEFAULT_WORKER_CONFIG_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_WORKER_CONFIG_LEASE_DURATION_MS = 60_000;
export const DEFAULT_WORKER_CONFIG_HEARTBEAT_INTERVAL_MS = 15_000;

const workerRuntimeSchema = z.object({
  WORKER_POLL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(500, 'WORKER_POLL_INTERVAL_MS must be at least 500 ms')
    .max(60_000, 'WORKER_POLL_INTERVAL_MS must not exceed 60000 ms')
    .default(DEFAULT_WORKER_CONFIG_POLL_INTERVAL_MS),
  WORKER_LEASE_DURATION_MS: z.coerce
    .number()
    .int()
    .min(10_000, 'WORKER_LEASE_DURATION_MS must be at least 10000 ms')
    .max(600_000, 'WORKER_LEASE_DURATION_MS must not exceed 600000 ms')
    .default(DEFAULT_WORKER_CONFIG_LEASE_DURATION_MS),
  WORKER_HEARTBEAT_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(1_000, 'WORKER_HEARTBEAT_INTERVAL_MS must be at least 1000 ms')
    .max(120_000, 'WORKER_HEARTBEAT_INTERVAL_MS must not exceed 120000 ms')
    .default(DEFAULT_WORKER_CONFIG_HEARTBEAT_INTERVAL_MS),
  WORKER_REDIS_WAKEUP_ENABLED: z.string().optional(),
});

export interface WorkerRuntimeConfig {
  readonly isProduction: boolean;
  readonly pollIntervalMs: number;
  readonly leaseDurationMs: number;
  readonly heartbeatIntervalMs: number;
  readonly redisWakeupEnabled: boolean;
  readonly redisUrl: string | undefined;
  readonly buildSandbox: BuildSandboxEnv;
  readonly artifactStorage: ArtifactStorageEnv;
}

export interface ParseWorkerEnvOptions {
  readonly isProduction?: boolean;
  readonly redisUrl?: string | undefined;
}

function parseOptionalBooleanFlag(
  rawValue: string | undefined,
  envKey: string,
): boolean | undefined {
  if (rawValue === undefined || rawValue.trim() === '') {
    return undefined;
  }
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  throw new Error(
    `Invalid worker configuration:\n  - ${envKey}: must be a boolean ("true", "false", "1", or "0")`,
  );
}

/**
 * Parses and validates standalone worker configuration without imposing
 * worker-only Docker or storage requirements on the HTTP API server process.
 */
export function parseWorkerEnv(
  rawEnv: Record<string, string | undefined> = process.env,
  options: ParseWorkerEnvOptions = {},
): WorkerRuntimeConfig {
  const baseEnv = parseEnv(rawEnv);
  const isProduction = options.isProduction ?? baseEnv.isProduction;
  const redisUrl = options.redisUrl !== undefined ? options.redisUrl : baseEnv.REDIS_URL;

  const parsedRuntime = workerRuntimeSchema.safeParse(rawEnv);
  if (!parsedRuntime.success) {
    const formatted = parsedRuntime.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 'worker'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid worker configuration:\n${formatted}`);
  }

  const runtime = parsedRuntime.data;
  if (
    runtime.WORKER_HEARTBEAT_INTERVAL_MS >= runtime.WORKER_LEASE_DURATION_MS / 2 ||
    runtime.WORKER_HEARTBEAT_INTERVAL_MS >= Math.floor(runtime.WORKER_LEASE_DURATION_MS / 2)
  ) {
    throw new Error(
      `Invalid worker configuration:\n  - WORKER_HEARTBEAT_INTERVAL_MS: WORKER_HEARTBEAT_INTERVAL_MS (${runtime.WORKER_HEARTBEAT_INTERVAL_MS}) must be strictly less than half of WORKER_LEASE_DURATION_MS (${runtime.WORKER_LEASE_DURATION_MS})`,
    );
  }

  const explicitWakeup = parseOptionalBooleanFlag(
    runtime.WORKER_REDIS_WAKEUP_ENABLED,
    'WORKER_REDIS_WAKEUP_ENABLED',
  );
  if (explicitWakeup === true && !redisUrl) {
    throw new Error(
      'Invalid worker configuration:\n  - REDIS_URL: REDIS_URL is required when WORKER_REDIS_WAKEUP_ENABLED=true',
    );
  }
  const redisWakeupEnabled = explicitWakeup ?? Boolean(redisUrl);

  const buildSandbox = parseBuildSandboxEnv(rawEnv, { isProduction });
  const artifactStorage = parseArtifactStorageEnv(rawEnv, { isProduction });

  if (isProduction) {
    if (!buildSandbox.enabled) {
      throw new Error(
        'Invalid worker configuration:\n  - BUILD_SANDBOX_ENABLED: BUILD_SANDBOX_ENABLED=true is required in production worker mode',
      );
    }
    if (!artifactStorage.enabled) {
      throw new Error(
        'Invalid worker configuration:\n  - ARTIFACT_STORAGE_ENABLED: ARTIFACT_STORAGE_ENABLED=true is required in production worker mode',
      );
    }
  }

  return Object.freeze({
    isProduction,
    pollIntervalMs: runtime.WORKER_POLL_INTERVAL_MS,
    leaseDurationMs: runtime.WORKER_LEASE_DURATION_MS,
    heartbeatIntervalMs: runtime.WORKER_HEARTBEAT_INTERVAL_MS,
    redisWakeupEnabled,
    redisUrl,
    buildSandbox,
    artifactStorage,
  });
}

export function sanitizeWorkerErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : 'Unexpected worker runtime error';
  const scrubbed = redactGitHubSecrets(raw)
    .replace(/(postgres(?:ql)?:\/\/)[^\s]+/gi, '$1[REDACTED]')
    .replace(/(rediss?:\/\/)[^\s]+/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)([^:@\s]+):([^@\s]+)@/gi, '$1[REDACTED]@')
    .replace(/-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g, '[REDACTED_KEY]');
  return scrubbed.slice(0, 400);
}

import { z } from 'zod';

export const SANDBOX_ENV_KEYS = [
  'BUILD_SANDBOX_ENABLED',
  'DOCKER_HOST',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
  'BUILD_SANDBOX_IMAGE',
  'BUILD_SANDBOX_CPU_CORES',
  'BUILD_SANDBOX_MEMORY_MB',
  'BUILD_SANDBOX_PIDS_LIMIT',
  'BUILD_SANDBOX_WORKSPACE_SIZE_MB',
  'BUILD_SANDBOX_TMP_SIZE_MB',
  'BUILD_SANDBOX_MAX_SOURCE_ARCHIVE_BYTES',
  'BUILD_SANDBOX_MAX_SOURCE_FILES',
  'BUILD_SANDBOX_MAX_EXTRACTED_BYTES',
  'BUILD_SANDBOX_TIMEOUT_MS',
  'BUILD_SANDBOX_MAX_LOG_BYTES',
  'BUILD_SANDBOX_MAX_OUTPUT_BYTES',
  'BUILD_SANDBOX_MAX_OUTPUT_FILES',
] as const;

export const SANDBOX_FIXED_UID = 10001;
export const SANDBOX_FIXED_GID = 10001;

// Pinned image ref validation: must be an explicit non-latest tag or @sha256 digest
const PINNED_IMAGE_WITH_DIGEST_PATTERN =
  /^[a-z0-9]+(?:[._/-][a-z0-9]+)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?@sha256:[a-f0-9]{64}$/;
const PINNED_IMAGE_WITH_TAG_PATTERN =
  /^[a-z0-9]+(?:[._/-][a-z0-9]+)*(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*:([A-Za-z0-9_][A-Za-z0-9._-]{0,127})$/;

export function isValidPinnedDockerImage(rawImage: string): boolean {
  const image = rawImage.trim();
  if (image.length === 0 || image.length > 256 || /\s/.test(image)) {
    return false;
  }

  if (PINNED_IMAGE_WITH_DIGEST_PATTERN.test(image)) {
    // Reject ":latest@sha256:..." to keep mutable tag names disallowed cleanly
    const beforeDigest = image.slice(0, image.indexOf('@sha256:'));
    const lastColon = beforeDigest.lastIndexOf(':');
    const lastSlash = beforeDigest.lastIndexOf('/');
    if (lastColon > lastSlash) {
      const tag = beforeDigest.slice(lastColon + 1);
      if (tag.toLowerCase() === 'latest') {
        return false;
      }
    }
    return true;
  }

  const tagMatch = PINNED_IMAGE_WITH_TAG_PATTERN.exec(image);
  if (!tagMatch) {
    return false;
  }
  const tag = tagMatch[1] ?? '';
  return tag.toLowerCase() !== 'latest';
}

export function isValidDockerHostEndpoint(rawHost: string): boolean {
  const endpoint = rawHost.trim();
  if (endpoint.length === 0 || /\s/.test(endpoint)) {
    return false;
  }
  if (endpoint.startsWith('unix:///') && endpoint.length > 'unix:///'.length) {
    return true;
  }
  if (endpoint.startsWith('npipe:////./pipe/') && endpoint.length > 'npipe:////./pipe/'.length) {
    return true;
  }
  try {
    const parsed = new URL(endpoint);
    if (parsed.username || parsed.password) {
      // Never allow embedded URL credentials in DOCKER_HOST
      return false;
    }
    return (
      (parsed.protocol === 'http:' ||
        parsed.protocol === 'https:' ||
        parsed.protocol === 'tcp:') &&
      parsed.hostname.length > 0 &&
      parsed.port.length > 0
    );
  } catch {
    return false;
  }
}

export interface BuildSandboxConfig {
  readonly dockerHost: string;
  readonly dockerTlsVerify: boolean;
  readonly dockerCertPath: string | null;
  readonly image: string;
  readonly uid: number;
  readonly gid: number;
  readonly cpuCores: number;
  readonly memoryMb: number;
  readonly pidsLimit: number;
  readonly workspaceSizeMb: number;
  readonly tmpSizeMb: number;
  readonly maxSourceArchiveBytes: number;
  readonly maxSourceFiles: number;
  readonly maxExtractedBytes: number;
  readonly timeoutMs: number;
  readonly maxLogBytes: number;
  readonly maxOutputBytes: number;
  readonly maxOutputFiles: number;
}

export type BuildSandboxEnv =
  | Readonly<{ enabled: false; config: null }>
  | Readonly<{ enabled: true; config: BuildSandboxConfig }>;

const enabledSandboxSchema = z.object({
  DOCKER_HOST: z
    .string({ required_error: 'DOCKER_HOST is required when BUILD_SANDBOX_ENABLED=true' })
    .trim()
    .refine(
      isValidDockerHostEndpoint,
      'DOCKER_HOST must be a valid unix:///, npipe:////./pipe/..., http://, https://, or tcp:// endpoint without embedded credentials',
    ),
  DOCKER_TLS_VERIFY: z
    .string()
    .optional()
    .transform((v) => v?.trim() === '1' || v?.trim()?.toLowerCase() === 'true'),
  DOCKER_CERT_PATH: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : null)),
  BUILD_SANDBOX_IMAGE: z
    .string({ required_error: 'BUILD_SANDBOX_IMAGE is required when BUILD_SANDBOX_ENABLED=true' })
    .trim()
    .refine(
      isValidPinnedDockerImage,
      'BUILD_SANDBOX_IMAGE must specify an explicit pinned non-latest tag or @sha256 digest',
    ),
  BUILD_SANDBOX_CPU_CORES: z.coerce.number().min(0.25).max(8).default(1),
  BUILD_SANDBOX_MEMORY_MB: z.coerce.number().int().min(128).max(8192).default(512),
  BUILD_SANDBOX_PIDS_LIMIT: z.coerce.number().int().min(16).max(2048).default(128),
  BUILD_SANDBOX_WORKSPACE_SIZE_MB: z.coerce.number().int().min(16).max(4096).default(256),
  BUILD_SANDBOX_TMP_SIZE_MB: z.coerce.number().int().min(16).max(1024).default(64),
  BUILD_SANDBOX_MAX_SOURCE_ARCHIVE_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(104_857_600)
    .default(26_214_400),
  BUILD_SANDBOX_MAX_SOURCE_FILES: z.coerce.number().int().min(10).max(50_000).default(10_000),
  BUILD_SANDBOX_MAX_EXTRACTED_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(524_288_000)
    .default(104_857_600),
  BUILD_SANDBOX_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(1_800_000).default(300_000),
  BUILD_SANDBOX_MAX_LOG_BYTES: z.coerce.number().int().min(1024).max(1_048_576).default(65_536),
  BUILD_SANDBOX_MAX_OUTPUT_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(262_144_000)
    .default(52_428_800),
  BUILD_SANDBOX_MAX_OUTPUT_FILES: z.coerce.number().int().min(1).max(50_000).default(10_000),
});

export interface ParseBuildSandboxEnvOptions {
  readonly isProduction?: boolean;
}

export function parseBuildSandboxEnv(
  rawEnv: Record<string, string | undefined> = process.env,
  options: ParseBuildSandboxEnvOptions = {},
): BuildSandboxEnv {
  const rawEnabled = rawEnv.BUILD_SANDBOX_ENABLED?.trim().toLowerCase();
  if (rawEnabled !== 'true' && rawEnabled !== '1') {
    return Object.freeze({ enabled: false, config: null });
  }

  const parsed = enabledSandboxSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 'sandbox'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid build sandbox configuration:\n${formatted}`);
  }

  const d = parsed.data;
  const isRemoteHttp =
    d.DOCKER_HOST.startsWith('http://') ||
    d.DOCKER_HOST.startsWith('https://') ||
    d.DOCKER_HOST.startsWith('tcp://');

  if (d.DOCKER_HOST.startsWith('http://') && d.DOCKER_TLS_VERIFY) {
    throw new Error(
      'Invalid build sandbox configuration:\n  - DOCKER_HOST: http:// scheme cannot be combined with DOCKER_TLS_VERIFY=1; use https:// or tcp://',
    );
  }

  if (d.DOCKER_TLS_VERIFY && !d.DOCKER_CERT_PATH) {
    throw new Error(
      'Invalid build sandbox configuration:\n  - DOCKER_CERT_PATH: DOCKER_CERT_PATH is required when DOCKER_TLS_VERIFY is enabled',
    );
  }

  if (options.isProduction && isRemoteHttp) {
    if (d.DOCKER_HOST.startsWith('http://') || !d.DOCKER_TLS_VERIFY || !d.DOCKER_CERT_PATH) {
      throw new Error(
        'Invalid build sandbox configuration:\n  - DOCKER_HOST: Remote Docker daemon endpoints in production require mutual TLS (https:// or tcp:// with DOCKER_TLS_VERIFY=1 and DOCKER_CERT_PATH)',
      );
    }
  }

  return Object.freeze({
    enabled: true,
    config: Object.freeze({
      dockerHost: d.DOCKER_HOST,
      dockerTlsVerify: d.DOCKER_TLS_VERIFY,
      dockerCertPath: d.DOCKER_CERT_PATH,
      image: d.BUILD_SANDBOX_IMAGE,
      uid: SANDBOX_FIXED_UID,
      gid: SANDBOX_FIXED_GID,
      cpuCores: d.BUILD_SANDBOX_CPU_CORES,
      memoryMb: d.BUILD_SANDBOX_MEMORY_MB,
      pidsLimit: d.BUILD_SANDBOX_PIDS_LIMIT,
      workspaceSizeMb: d.BUILD_SANDBOX_WORKSPACE_SIZE_MB,
      tmpSizeMb: d.BUILD_SANDBOX_TMP_SIZE_MB,
      maxSourceArchiveBytes: d.BUILD_SANDBOX_MAX_SOURCE_ARCHIVE_BYTES,
      maxSourceFiles: d.BUILD_SANDBOX_MAX_SOURCE_FILES,
      maxExtractedBytes: d.BUILD_SANDBOX_MAX_EXTRACTED_BYTES,
      timeoutMs: d.BUILD_SANDBOX_TIMEOUT_MS,
      maxLogBytes: d.BUILD_SANDBOX_MAX_LOG_BYTES,
      maxOutputBytes: d.BUILD_SANDBOX_MAX_OUTPUT_BYTES,
      maxOutputFiles: d.BUILD_SANDBOX_MAX_OUTPUT_FILES,
    }),
  });
}

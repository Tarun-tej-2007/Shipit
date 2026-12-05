import crypto from 'node:crypto';
import { z } from 'zod';

export const GITHUB_ENV_KEYS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_CLIENT_SECRET',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_NAME',
  'GITHUB_APP_WEBHOOK_SECRET',
  'GITHUB_APP_CALLBACK_URL',
] as const;

export type GitHubEnvKey = (typeof GITHUB_ENV_KEYS)[number];

export interface GitHubAppConfig {
  readonly appId: number;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly privateKey: string;
  readonly appName: string;
  readonly webhookSecret: string;
  readonly callbackUrl: string;
}

export type GitHubIntegrationEnv =
  | Readonly<{ enabled: false; config: null }>
  | Readonly<{ enabled: true; config: GitHubAppConfig }>;

export function normalizePrivateKey(rawKey: string): string {
  let normalized = rawKey.trim();

  if (
    (normalized.startsWith('"') && normalized.endsWith('"')) ||
    (normalized.startsWith("'") && normalized.endsWith("'"))
  ) {
    normalized = normalized.slice(1, -1).trim();
  }

  normalized = normalized.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n');

  if (!normalized.endsWith('\n')) {
    normalized += '\n';
  }

  return normalized;
}

function isValidRsaPrivateKeyPem(pem: string): boolean {
  if (
    !pem.includes('-----BEGIN RSA PRIVATE KEY-----') &&
    !pem.includes('-----BEGIN PRIVATE KEY-----')
  ) {
    return false;
  }

  try {
    const keyObject = crypto.createPrivateKey({
      key: pem,
      format: 'pem',
    });
    return keyObject.type === 'private' && keyObject.asymmetricKeyType === 'rsa';
  } catch {
    return false;
  }
}

const githubAppEnvSchema = z.object({
  GITHUB_APP_ID: z
    .string({ required_error: 'GITHUB_APP_ID is required' })
    .trim()
    .regex(/^[1-9][0-9]*$/, 'GITHUB_APP_ID must be a positive integer')
    .transform((val) => Number.parseInt(val, 10))
    .refine((num) => Number.isSafeInteger(num) && num > 0, 'GITHUB_APP_ID must be a valid integer'),
  GITHUB_APP_CLIENT_ID: z
    .string({ required_error: 'GITHUB_APP_CLIENT_ID is required' })
    .trim()
    .min(1, 'GITHUB_APP_CLIENT_ID cannot be empty'),
  GITHUB_APP_CLIENT_SECRET: z
    .string({ required_error: 'GITHUB_APP_CLIENT_SECRET is required' })
    .trim()
    .min(8, 'GITHUB_APP_CLIENT_SECRET must be at least 8 characters long'),
  GITHUB_APP_PRIVATE_KEY: z
    .string({ required_error: 'GITHUB_APP_PRIVATE_KEY is required' })
    .transform((val) => normalizePrivateKey(val))
    .refine(
      (pem) => isValidRsaPrivateKeyPem(pem),
      'GITHUB_APP_PRIVATE_KEY must be a valid RSA private key in PEM format',
    ),
  GITHUB_APP_NAME: z
    .string({ required_error: 'GITHUB_APP_NAME is required' })
    .trim()
    .min(1, 'GITHUB_APP_NAME cannot be empty')
    .max(64, 'GITHUB_APP_NAME must not exceed 64 characters')
    .regex(
      /^[a-zA-Z0-9-]+$/,
      'GITHUB_APP_NAME must contain only alphanumeric characters and hyphens',
    ),
  GITHUB_APP_WEBHOOK_SECRET: z
    .string({ required_error: 'GITHUB_APP_WEBHOOK_SECRET is required' })
    .trim()
    .min(8, 'GITHUB_APP_WEBHOOK_SECRET must be at least 8 characters long'),
  GITHUB_APP_CALLBACK_URL: z
    .string({ required_error: 'GITHUB_APP_CALLBACK_URL is required' })
    .trim()
    .url('GITHUB_APP_CALLBACK_URL must be a valid URL')
    .refine(
      (url) => url.startsWith('https://') || url.startsWith('http://'),
      'GITHUB_APP_CALLBACK_URL must use http:// or https:// protocol',
    ),
});

export function parseGitHubEnv(rawEnv: Record<string, string | undefined>): GitHubIntegrationEnv {
  const populatedKeys = GITHUB_ENV_KEYS.filter((key) => {
    const value = rawEnv[key];
    return typeof value === 'string' && value.trim().length > 0;
  });

  // Intentionally unconfigured when all GitHub App environment variables are omitted
  if (populatedKeys.length === 0) {
    return Object.freeze({ enabled: false, config: null });
  }

  const normalizedInput: Record<string, string | undefined> = {};
  for (const key of GITHUB_ENV_KEYS) {
    const raw = rawEnv[key];
    normalizedInput[key] = typeof raw === 'string' && raw.trim().length > 0 ? raw : undefined;
  }

  const parsed = githubAppEnvSchema.safeParse(normalizedInput);
  if (!parsed.success) {
    // Only report field names and validation reasons; never echo raw values or secrets
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 'github'}: ${issue.message}`)
      .join('\n');

    throw new Error(
      `Invalid GitHub App configuration (either configure all GITHUB_APP_* variables or leave all unset to disable GitHub integration):\n${details}`,
    );
  }

  const config: GitHubAppConfig = Object.freeze({
    appId: parsed.data.GITHUB_APP_ID,
    clientId: parsed.data.GITHUB_APP_CLIENT_ID,
    clientSecret: parsed.data.GITHUB_APP_CLIENT_SECRET,
    privateKey: parsed.data.GITHUB_APP_PRIVATE_KEY,
    appName: parsed.data.GITHUB_APP_NAME,
    webhookSecret: parsed.data.GITHUB_APP_WEBHOOK_SECRET,
    callbackUrl: parsed.data.GITHUB_APP_CALLBACK_URL,
  });

  return Object.freeze({ enabled: true, config });
}

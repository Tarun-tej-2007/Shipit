import type { GitHubSyncFailureCode } from '@shipit/shared';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/errors.js';

const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_TOKEN_PATTERN = /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi;
const GITHUB_TOKEN_PATTERN = /\b(?:gho|ghp|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}\b/g;

export function redactGitHubSecrets(input: string, secrets: readonly string[] = []): string {
  let sanitized = input
    .replace(PEM_PRIVATE_KEY_PATTERN, '[REDACTED_PRIVATE_KEY]')
    .replace(BEARER_TOKEN_PATTERN, 'Bearer [REDACTED]')
    .replace(GITHUB_TOKEN_PATTERN, '[REDACTED_GITHUB_TOKEN]');

  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
  }

  return sanitized;
}

export class GitHubIntegrationError extends AppError {
  constructor(message: string, statusCode: number, code: string) {
    super(redactGitHubSecrets(message), statusCode, code);
  }
}

export class GitHubConfigurationError extends GitHubIntegrationError {
  constructor(message = 'GitHub App configuration is invalid') {
    super(message, 500, 'GITHUB_CONFIGURATION_ERROR');
  }
}

export class GitHubNotConfiguredError extends GitHubIntegrationError {
  constructor(
    message = 'GitHub App integration is not configured in this environment',
  ) {
    super(message, 503, 'GITHUB_NOT_CONFIGURED');
  }
}

export class GitHubAuthenticationError extends GitHubIntegrationError {
  constructor(message = 'GitHub App authentication failed') {
    super(message, 502, 'GITHUB_AUTH_ERROR');
  }
}

export class GitHubOAuthStateError extends GitHubIntegrationError {
  constructor(
    message = 'GitHub OAuth state is missing, invalid, expired, or has already been used',
    code = 'INVALID_OR_EXPIRED_OAUTH_STATE',
  ) {
    super(message, 400, code);
  }
}

export class GitHubOAuthDeniedError extends GitHubIntegrationError {
  constructor(message = 'GitHub authorization was denied or cancelled') {
    super(message, 400, 'GITHUB_OAUTH_DENIED');
  }
}

export class GitHubOAuthExchangeError extends GitHubIntegrationError {
  constructor(
    message = 'Failed to exchange GitHub authorization code',
    secretsToRedact: readonly string[] = [],
  ) {
    super(redactGitHubSecrets(message, secretsToRedact), 502, 'GITHUB_OAUTH_EXCHANGE_FAILED');
  }
}

export class GitHubInstallationOwnershipError extends GitHubIntegrationError {
  constructor(
    message = 'Authenticated GitHub user does not own or have access to the specified installation',
    code = 'GITHUB_INSTALLATION_NOT_OWNED',
  ) {
    super(message, 403, code);
  }
}

export class GitHubInstallationConflictError extends GitHubIntegrationError {
  constructor(
    message = 'This GitHub installation is already connected to another ShipIt account',
    code = 'GITHUB_INSTALLATION_OWNERSHIP_CONFLICT',
  ) {
    super(message, 409, code);
  }
}

export class GitHubInstallationPersistenceError extends GitHubIntegrationError {
  constructor(
    message = 'Failed to persist verified GitHub installation',
    code = 'GITHUB_INSTALLATION_PERSISTENCE_FAILED',
  ) {
    super(message, 500, code);
  }
}

export class GitHubInstallationNotFoundError extends GitHubIntegrationError {
  constructor(
    message = 'GitHub installation not found',
    code = 'GITHUB_INSTALLATION_NOT_FOUND',
  ) {
    super(message, 404, code);
  }
}

export class GitHubInstallationUninstalledError extends GitHubIntegrationError {
  constructor(
    message = 'GitHub installation has already been uninstalled and cannot be locally disconnected',
    code = 'GITHUB_INSTALLATION_UNINSTALLED',
  ) {
    super(message, 409, code);
  }
}

export class GitHubWebhookSignatureError extends GitHubIntegrationError {
  constructor(
    message = 'Invalid GitHub webhook signature',
    code = 'INVALID_WEBHOOK_SIGNATURE',
  ) {
    super(message, 401, code);
  }
}

export class GitHubWebhookHeaderError extends GitHubIntegrationError {
  constructor(
    message = 'Missing or invalid GitHub webhook headers',
    code = 'INVALID_WEBHOOK_HEADERS',
  ) {
    super(message, 400, code);
  }
}

export class GitHubWebhookPayloadError extends GitHubIntegrationError {
  constructor(
    message = 'Malformed or invalid GitHub webhook payload',
    code = 'INVALID_WEBHOOK_PAYLOAD',
  ) {
    super(message, 400, code);
  }
}

export class GitHubWebhookAppMismatchError extends GitHubIntegrationError {
  constructor(
    message = 'GitHub webhook event does not belong to the configured ShipIt GitHub App',
    code = 'GITHUB_WEBHOOK_APP_MISMATCH',
  ) {
    super(message, 403, code);
  }
}

export class GitHubInstallationInactiveError extends GitHubIntegrationError {
  constructor(
    message = 'GitHub installation is not active',
    code = 'GITHUB_INSTALLATION_NOT_ACTIVE',
  ) {
    super(message, 409, code);
  }
}

export interface GitHubRateLimitHeaders {
  readonly 'x-ratelimit-remaining'?: string;
  readonly 'x-ratelimit-reset'?: string;
  readonly 'retry-after'?: string;
}

const PRESERVED_RATE_LIMIT_HEADER_KEYS = [
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'retry-after',
] as const;

const RATE_LIMIT_MESSAGE_PATTERN = /(?:rate\s*limit|secondary\s+rate\s+limit|abuse)/i;
const REJECTED_UPSTREAM_STATUSES = new Set([400, 401, 403, 404, 422]);

/**
 * Extracts only non-sensitive GitHub rate-limit headers from upstream response headers.
 */
export function extractGitHubRateLimitHeaders(
  headers?: Readonly<Record<string, string>>,
): Readonly<GitHubRateLimitHeaders> {
  if (!headers) {
    return Object.freeze({});
  }

  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      normalized[key.toLowerCase()] = trimmed;
    }
  }

  const extracted: {
    'x-ratelimit-remaining'?: string;
    'x-ratelimit-reset'?: string;
    'retry-after'?: string;
  } = {};

  for (const allowedKey of PRESERVED_RATE_LIMIT_HEADER_KEYS) {
    const value = normalized[allowedKey];
    if (value !== undefined) {
      extracted[allowedKey] = value;
    }
  }

  return Object.freeze(extracted);
}

export class GitHubRateLimitError extends GitHubIntegrationError {
  public readonly upstreamHeaders: Readonly<GitHubRateLimitHeaders>;

  constructor(
    message = 'GitHub API rate limit exceeded; please retry shortly',
    code = 'GITHUB_RATE_LIMITED',
    upstreamHeaders?: Readonly<Record<string, string>>,
  ) {
    super(message, 429, code);
    this.upstreamHeaders = extractGitHubRateLimitHeaders(upstreamHeaders);
  }
}

export interface GitHubApiErrorOptions {
  readonly failureCategory?: GitHubSyncFailureCode;
}

export class GitHubApiError extends GitHubIntegrationError {
  public readonly upstreamStatus: number;
  public readonly upstreamHeaders: Readonly<GitHubRateLimitHeaders>;
  public readonly failureCategory?: GitHubSyncFailureCode;

  constructor(
    message: string,
    upstreamStatus: number,
    statusCode = 502,
    secretsToRedact: readonly string[] = [],
    upstreamHeaders?: Readonly<Record<string, string>>,
    options: GitHubApiErrorOptions = {},
  ) {
    super(redactGitHubSecrets(message, secretsToRedact), statusCode, 'GITHUB_API_ERROR');
    this.upstreamStatus = upstreamStatus;
    this.upstreamHeaders = extractGitHubRateLimitHeaders(upstreamHeaders);
    this.failureCategory = options.failureCategory;
  }
}

/**
 * Determines whether an upstream `GitHubApiError` represents a primary or secondary rate limit.
 */
export function isGitHubRateLimitError(error: GitHubApiError): boolean {
  if (error.upstreamStatus === 429) {
    return true;
  }

  if (error.upstreamStatus !== 403) {
    return false;
  }

  if (error.upstreamHeaders['x-ratelimit-remaining'] === '0') {
    return true;
  }

  if (error.upstreamHeaders['retry-after'] !== undefined) {
    return true;
  }

  return RATE_LIMIT_MESSAGE_PATTERN.test(error.message);
}

export function mapUpstreamGitHubError(params: {
  readonly error: unknown;
  readonly operation: string;
  readonly installationId: bigint;
  readonly rejectedMessage: string;
  readonly failedMessage: string;
  readonly secretsToRedact: readonly string[];
}): GitHubRateLimitError | GitHubApiError {
  const { error, operation, installationId, rejectedMessage, failedMessage, secretsToRedact } =
    params;

  if (error instanceof GitHubApiError) {
    if (isGitHubRateLimitError(error)) {
      logger.warn(
        {
          operation,
          installationId: installationId.toString(),
          upstreamStatus: error.upstreamStatus,
          category: 'RATE_LIMITED',
          ...error.upstreamHeaders,
        },
        'GitHub upstream rate limit encountered',
      );
      return new GitHubRateLimitError(undefined, 'GITHUB_RATE_LIMITED', error.upstreamHeaders);
    }

    const isRejected = REJECTED_UPSTREAM_STATUSES.has(error.upstreamStatus);
    const safeMessage = isRejected ? rejectedMessage : failedMessage;
    const derivedCategory: GitHubSyncFailureCode =
      error.failureCategory ??
      (error.upstreamStatus === 401
        ? 'AUTHENTICATION_FAILED'
        : error.upstreamStatus === 403
          ? 'AUTHORIZATION_FAILED'
          : error.upstreamStatus === 404
            ? 'REPOSITORY_INACCESSIBLE'
            : error.upstreamStatus >= 500
              ? 'UPSTREAM_SERVER_ERROR'
              : 'INVALID_UPSTREAM_RESPONSE');

    logger.warn(
      {
        operation,
        installationId: installationId.toString(),
        upstreamStatus: error.upstreamStatus,
        category: derivedCategory,
        ...error.upstreamHeaders,
      },
      safeMessage,
    );

    return new GitHubApiError(
      safeMessage,
      error.upstreamStatus,
      502,
      secretsToRedact,
      error.upstreamHeaders,
      { failureCategory: derivedCategory },
    );
  }

  logger.warn(
    {
      operation,
      installationId: installationId.toString(),
      errorName: error instanceof Error ? error.name : 'UnknownError',
      category: 'CONNECTION_FAILED',
    },
    failedMessage,
  );

  return new GitHubApiError(failedMessage, 502, 502, secretsToRedact, undefined, {
    failureCategory: 'CONNECTION_FAILED',
  });
}

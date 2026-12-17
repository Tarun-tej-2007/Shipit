import { Prisma } from '@prisma/client';
import {
  GITHUB_SYNC_FAILURE_CODES,
  type GitHubSyncFailureCode,
} from '@shipit/shared';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/errors.js';
import type { GitHubCallTimeoutOptions } from './github.types.js';
import {
  GitHubApiError,
  GitHubAuthenticationError,
  GitHubConfigurationError,
  GitHubInstallationInactiveError,
  GitHubInstallationNotFoundError,
  GitHubInstallationOwnershipError,
  GitHubInstallationPersistenceError,
  GitHubNotConfiguredError,
  GitHubRateLimitError,
  type GitHubRateLimitHeaders,
  GitHubWebhookAppMismatchError,
  isGitHubRateLimitError,
} from './github.errors.js';

const FAILURE_CODE_SET = new Set<string>(GITHUB_SYNC_FAILURE_CODES);

export const SAFE_SYNC_FAILURE_MESSAGES: Readonly<Record<GitHubSyncFailureCode, string>> =
  Object.freeze({
    AUTHENTICATION_FAILED:
      'GitHub App authentication failed while preparing repository synchronization.',
    AUTHORIZATION_FAILED:
      'GitHub rejected repository synchronization due to insufficient installation or project permissions.',
    RATE_LIMITED:
      'GitHub API rate limit was reached. Synchronization can be retried after the rate-limit window resets.',
    NETWORK_TIMEOUT:
      'Timed out waiting for a response from GitHub. Synchronization can be retried.',
    CONNECTION_FAILED:
      'Unable to reach GitHub over the network. Synchronization can be retried.',
    UPSTREAM_SERVER_ERROR:
      'GitHub returned a temporary server error. Synchronization can be retried.',
    INVALID_UPSTREAM_RESPONSE:
      'GitHub returned an unexpected or malformed response during synchronization.',
    DISCOVERY_TRUNCATED:
      'Installation repository discovery exceeded the pagination safety limit before locating the selected repository.',
    INSTALLATION_INACTIVE:
      'Linked GitHub installation is suspended, disconnected, or uninstalled.',
    REPOSITORY_INACCESSIBLE:
      'Selected repository was not accessible under the linked GitHub installation.',
    REPOSITORY_DELETED:
      'Selected repository was deleted on GitHub and cannot be synchronized.',
    PERSISTENCE_FAILED:
      'An internal error occurred while saving synchronization state. Synchronization can be retried.',
    SYNC_INTERRUPTED:
      'Previous repository synchronization did not complete before its lease expired. Synchronization can be retried.',
    NOT_CONFIGURED:
      'GitHub App integration is not configured in this environment.',
    SYNC_CONFLICT:
      'Synchronization was superseded by a concurrent installation, selection, or newer sync update.',
  });

export function parseGitHubSyncFailureCode(
  raw: string | null | undefined,
): GitHubSyncFailureCode | null {
  if (!raw || !FAILURE_CODE_SET.has(raw)) {
    return null;
  }
  return raw as GitHubSyncFailureCode;
}

export function getSafeSyncFailureMessage(code: string | null | undefined): string | null {
  const parsed = parseGitHubSyncFailureCode(code);
  return parsed ? SAFE_SYNC_FAILURE_MESSAGES[parsed] : null;
}

export interface ClassifiedGitHubSyncFailure {
  readonly category: GitHubSyncFailureCode;
  readonly retryable: boolean;
  readonly autoRetryable: boolean;
  readonly retryAfterMs: number | null;
  readonly upstreamStatus: number | null;
  readonly safeMessage: string;
}

export interface SyncRetryExecutionOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxRetryAfterWaitMs?: number;
  readonly maxTotalDurationMs?: number;
  readonly sleepFn?: (delayMs: number) => Promise<void>;
  readonly randomFn?: () => number;
  readonly nowFn?: () => number;
}

export const DEFAULT_SYNC_MAX_DURATION_MS = 90_000;
export const DEFAULT_GITHUB_HTTP_REQUEST_TIMEOUT_MS = 10_000;

export const DEFAULT_SYNC_RETRY_OPTIONS: Readonly<
  Required<
    Pick<
      SyncRetryExecutionOptions,
      'maxAttempts' | 'baseDelayMs' | 'maxDelayMs' | 'maxRetryAfterWaitMs' | 'maxTotalDurationMs'
    >
  >
> = Object.freeze({
  maxAttempts: 3,
  baseDelayMs: 150,
  maxDelayMs: 1500,
  maxRetryAfterWaitMs: 1500,
  maxTotalDurationMs: DEFAULT_SYNC_MAX_DURATION_MS,
});

/**
 * Resolves the remaining per-request timeout bounded by an optional overall sync deadline.
 * Throws a classified NETWORK_TIMEOUT error before starting a call once the deadline expires.
 */
export function resolveRemainingRequestTimeoutMs(
  timeoutOptions?: GitHubCallTimeoutOptions,
  defaultTimeoutMs: number = DEFAULT_GITHUB_HTTP_REQUEST_TIMEOUT_MS,
  secretsToRedact: readonly string[] = [],
): number {
  if (timeoutOptions?.deadlineMs === undefined) {
    return defaultTimeoutMs;
  }

  const nowMs = (timeoutOptions.nowFn ?? Date.now)();
  const remainingMs = Math.floor(timeoutOptions.deadlineMs - nowMs);
  if (remainingMs <= 0) {
    throw new GitHubApiError(
      'GitHub API request timed out',
      502,
      502,
      secretsToRedact,
      undefined,
      { failureCategory: 'NETWORK_TIMEOUT' },
    );
  }

  return Math.min(defaultTimeoutMs, remainingMs);
}

/**
 * Maximum age (ms) an IN_PROGRESS synchronization lease may remain active before
 * another process or status check treats the operation as abandoned and recoverable.
 */
export const STALE_SYNC_IN_PROGRESS_THRESHOLD_MS = 120_000;

export function isSyncInProgressStale(
  lastSyncAttemptAt: Date | null | undefined,
  nowMs: number = Date.now(),
  staleThresholdMs: number = STALE_SYNC_IN_PROGRESS_THRESHOLD_MS,
): boolean {
  if (!(lastSyncAttemptAt instanceof Date) || Number.isNaN(lastSyncAttemptAt.getTime())) {
    return true;
  }
  return nowMs - lastSyncAttemptAt.getTime() >= Math.max(0, staleThresholdMs);
}

const RETRY_EXECUTION_METADATA = new WeakMap<
  object,
  { readonly attemptCount: number; readonly classified: ClassifiedGitHubSyncFailure }
>();

export function getSyncRetryFailureMetadata(error: unknown): {
  readonly attemptCount: number;
  readonly classified: ClassifiedGitHubSyncFailure;
} {
  if (typeof error === 'object' && error !== null) {
    const stored = RETRY_EXECUTION_METADATA.get(error);
    if (stored) {
      return stored;
    }
  }
  return {
    attemptCount: 1,
    classified: classifyGitHubSyncError(error),
  };
}

/**
 * Parses normalized GitHub `Retry-After` and `x-ratelimit-reset` headers into
 * a non-negative delay in milliseconds, returning `null` if unavailable or invalid.
 */
export function parseGitHubRetryDelayMs(
  headers?: Readonly<GitHubRateLimitHeaders>,
  nowMs: number = Date.now(),
): number | null {
  if (!headers) {
    return null;
  }

  let resolvedDelayMs: number | null = null;

  const rawRetryAfter = headers['retry-after']?.trim();
  if (rawRetryAfter && rawRetryAfter.length > 0) {
    if (/^[0-9]+$/.test(rawRetryAfter)) {
      const seconds = Number(rawRetryAfter);
      if (Number.isFinite(seconds) && seconds >= 0) {
        resolvedDelayMs = Math.max(0, seconds * 1000);
      }
    } else {
      const parsedDateMs = Date.parse(rawRetryAfter);
      if (Number.isFinite(parsedDateMs)) {
        resolvedDelayMs = Math.max(0, parsedDateMs - nowMs);
      }
    }
  }

  const rawReset = headers['x-ratelimit-reset']?.trim();
  if (rawReset && /^[0-9]+$/.test(rawReset)) {
    const resetEpochSeconds = Number(rawReset);
    if (Number.isFinite(resetEpochSeconds)) {
      const resetDelayMs = Math.max(0, resetEpochSeconds * 1000 - nowMs);
      resolvedDelayMs =
        resolvedDelayMs === null ? resetDelayMs : Math.max(resolvedDelayMs, resetDelayMs);
    }
  }

  return resolvedDelayMs;
}

function classifyApiErrorCategory(error: GitHubApiError): GitHubSyncFailureCode {
  if (isGitHubRateLimitError(error)) {
    return 'RATE_LIMITED';
  }
  if (error.failureCategory) {
    return error.failureCategory;
  }
  if (error.upstreamStatus === 401) {
    return 'AUTHENTICATION_FAILED';
  }
  if (error.upstreamStatus === 403) {
    return 'AUTHORIZATION_FAILED';
  }
  if (error.upstreamStatus === 404) {
    return 'REPOSITORY_INACCESSIBLE';
  }
  if (error.upstreamStatus >= 500) {
    return 'UPSTREAM_SERVER_ERROR';
  }
  return 'INVALID_UPSTREAM_RESPONSE';
}

export function classifyGitHubSyncError(
  error: unknown,
  nowMs: number = Date.now(),
): ClassifiedGitHubSyncFailure {
  if (error instanceof GitHubRateLimitError) {
    return {
      category: 'RATE_LIMITED',
      retryable: true,
      autoRetryable: true,
      retryAfterMs: parseGitHubRetryDelayMs(error.upstreamHeaders, nowMs),
      upstreamStatus: 429,
      safeMessage: SAFE_SYNC_FAILURE_MESSAGES.RATE_LIMITED,
    };
  }

  if (error instanceof GitHubAuthenticationError) {
    return {
      category: 'AUTHENTICATION_FAILED',
      retryable: false,
      autoRetryable: false,
      retryAfterMs: null,
      upstreamStatus: null,
      safeMessage: SAFE_SYNC_FAILURE_MESSAGES.AUTHENTICATION_FAILED,
    };
  }

  if (
    error instanceof GitHubInstallationOwnershipError ||
    error instanceof GitHubWebhookAppMismatchError
  ) {
    return {
      category: 'AUTHORIZATION_FAILED',
      retryable: false,
      autoRetryable: false,
      retryAfterMs: null,
      upstreamStatus: null,
      safeMessage: SAFE_SYNC_FAILURE_MESSAGES.AUTHORIZATION_FAILED,
    };
  }

  if (error instanceof GitHubInstallationInactiveError) {
    return {
      category: 'INSTALLATION_INACTIVE',
      retryable: false,
      autoRetryable: false,
      retryAfterMs: null,
      upstreamStatus: null,
      safeMessage: SAFE_SYNC_FAILURE_MESSAGES.INSTALLATION_INACTIVE,
    };
  }

  if (error instanceof GitHubInstallationNotFoundError) {
    return {
      category: 'AUTHORIZATION_FAILED',
      retryable: false,
      autoRetryable: false,
      retryAfterMs: null,
      upstreamStatus: null,
      safeMessage: SAFE_SYNC_FAILURE_MESSAGES.AUTHORIZATION_FAILED,
    };
  }

  if (error instanceof GitHubNotConfiguredError || error instanceof GitHubConfigurationError) {
    return {
      category: 'NOT_CONFIGURED',
      retryable: false,
      autoRetryable: false,
      retryAfterMs: null,
      upstreamStatus: null,
      safeMessage: SAFE_SYNC_FAILURE_MESSAGES.NOT_CONFIGURED,
    };
  }

  if (
    error instanceof GitHubInstallationPersistenceError ||
    error instanceof Prisma.PrismaClientKnownRequestError ||
    error instanceof Prisma.PrismaClientUnknownRequestError
  ) {
    return {
      category: 'PERSISTENCE_FAILED',
      retryable: true,
      autoRetryable: false,
      retryAfterMs: null,
      upstreamStatus: null,
      safeMessage: SAFE_SYNC_FAILURE_MESSAGES.PERSISTENCE_FAILED,
    };
  }

  if (error instanceof GitHubApiError) {
    const category = classifyApiErrorCategory(error);
    const retryAfterMs = parseGitHubRetryDelayMs(error.upstreamHeaders, nowMs);
    const retryable =
      category === 'RATE_LIMITED' ||
      category === 'NETWORK_TIMEOUT' ||
      category === 'CONNECTION_FAILED' ||
      category === 'UPSTREAM_SERVER_ERROR';

    return {
      category,
      retryable,
      autoRetryable: retryable,
      retryAfterMs,
      upstreamStatus: error.upstreamStatus,
      safeMessage: SAFE_SYNC_FAILURE_MESSAGES[category],
    };
  }

  if (error instanceof AppError) {
    switch (error.code) {
      case 'PROJECT_GITHUB_REPOSITORY_DELETED':
        return {
          category: 'REPOSITORY_DELETED',
          retryable: false,
          autoRetryable: false,
          retryAfterMs: null,
          upstreamStatus: null,
          safeMessage: SAFE_SYNC_FAILURE_MESSAGES.REPOSITORY_DELETED,
        };
      case 'GITHUB_INSTALLATION_NOT_ACTIVE':
        return {
          category: 'INSTALLATION_INACTIVE',
          retryable: false,
          autoRetryable: false,
          retryAfterMs: null,
          upstreamStatus: null,
          safeMessage: SAFE_SYNC_FAILURE_MESSAGES.INSTALLATION_INACTIVE,
        };
      case 'GITHUB_INSTALLATION_NOT_FOUND':
      case 'FORBIDDEN_PROJECT_ACTION':
        return {
          category: 'AUTHORIZATION_FAILED',
          retryable: false,
          autoRetryable: false,
          retryAfterMs: null,
          upstreamStatus: null,
          safeMessage: SAFE_SYNC_FAILURE_MESSAGES.AUTHORIZATION_FAILED,
        };
      case 'GITHUB_REPOSITORY_NOT_ACCESSIBLE':
        return {
          category: 'REPOSITORY_INACCESSIBLE',
          retryable: false,
          autoRetryable: false,
          retryAfterMs: null,
          upstreamStatus: null,
          safeMessage: SAFE_SYNC_FAILURE_MESSAGES.REPOSITORY_INACCESSIBLE,
        };
      case 'PROJECT_GITHUB_SYNC_STALE':
      case 'PROJECT_GITHUB_SYNC_IN_PROGRESS':
      case 'PROJECT_GITHUB_REPOSITORY_CHANGED':
      case 'PROJECT_GITHUB_INSTALLATION_CHANGED':
      case 'PROJECT_GITHUB_INSTALLATION_NOT_LINKED':
      case 'PROJECT_GITHUB_REPOSITORY_NOT_SELECTED':
        return {
          category: 'SYNC_CONFLICT',
          retryable: false,
          autoRetryable: false,
          retryAfterMs: null,
          upstreamStatus: null,
          safeMessage: SAFE_SYNC_FAILURE_MESSAGES.SYNC_CONFLICT,
        };
      case 'PROJECT_GITHUB_OPERATION_FAILED':
      case 'PROJECT_GITHUB_PERSISTENCE_ERROR':
        return {
          category: 'PERSISTENCE_FAILED',
          retryable: true,
          autoRetryable: false,
          retryAfterMs: null,
          upstreamStatus: null,
          safeMessage: SAFE_SYNC_FAILURE_MESSAGES.PERSISTENCE_FAILED,
        };
      default:
        return {
          category: 'PERSISTENCE_FAILED',
          retryable: false,
          autoRetryable: false,
          retryAfterMs: null,
          upstreamStatus: null,
          safeMessage: SAFE_SYNC_FAILURE_MESSAGES.PERSISTENCE_FAILED,
        };
    }
  }

  return {
    category: 'PERSISTENCE_FAILED',
    retryable: true,
    autoRetryable: false,
    retryAfterMs: null,
    upstreamStatus: null,
    safeMessage: SAFE_SYNC_FAILURE_MESSAGES.PERSISTENCE_FAILED,
  };
}

/**
 * Computes bounded exponential backoff with equal jitter, returning `null` if an
 * automatic retry within the request lifecycle would violate rate-limit semantics
 * or exceed `maxRetryAfterWaitMs`.
 */
export function computeSyncRetryDelayMs(params: {
  readonly classified: ClassifiedGitHubSyncFailure;
  readonly attempt: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly maxRetryAfterWaitMs: number;
  readonly randomFn: () => number;
}): number | null {
  const { classified, attempt, baseDelayMs, maxDelayMs, maxRetryAfterWaitMs, randomFn } = params;
  if (!classified.autoRetryable) {
    return null;
  }

  // Rate limits without an explicit short retry/reset header must fail closed immediately
  // to avoid hammering GitHub, leaving caller-initiated retry enabled.
  if (classified.category === 'RATE_LIMITED' && classified.retryAfterMs === null) {
    return null;
  }

  if (classified.retryAfterMs !== null && classified.retryAfterMs > maxRetryAfterWaitMs) {
    return null;
  }

  const exponent = Math.max(0, attempt - 1);
  const cappedExp = Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
  const clampedRandom = Math.min(1, Math.max(0, randomFn()));
  const jitteredBackoffMs = Math.round(cappedExp * (0.5 + 0.5 * clampedRandom));

  if (classified.retryAfterMs !== null) {
    return Math.min(maxRetryAfterWaitMs, Math.max(jitteredBackoffMs, classified.retryAfterMs));
  }

  return jitteredBackoffMs;
}

function defaultSleep(delayMs: number): Promise<void> {
  if (delayMs <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

export interface SyncLogContext {
  readonly projectId?: string;
  readonly repositorySelectionId?: string;
  readonly installationId: bigint;
  readonly syncSource: 'manual' | 'webhook';
  readonly deliveryId?: string;
}

/**
 * Executes an upstream GitHub synchronization read/verification operation with bounded
 * request-level retries and an overall execution deadline (no database locks held).
 * Attaches attempt count and sanitized classification metadata on failure.
 */
export async function executeWithSyncRetry<T>(params: {
  readonly operation: (attempt: number, timeoutOptions: GitHubCallTimeoutOptions) => Promise<T>;
  readonly logContext: SyncLogContext;
  readonly options?: SyncRetryExecutionOptions;
}): Promise<{ readonly value: T; readonly attemptCount: number; readonly durationMs: number }> {
  const maxAttempts = Math.max(
    1,
    params.options?.maxAttempts ?? DEFAULT_SYNC_RETRY_OPTIONS.maxAttempts,
  );
  const baseDelayMs = Math.max(
    0,
    params.options?.baseDelayMs ?? DEFAULT_SYNC_RETRY_OPTIONS.baseDelayMs,
  );
  const maxDelayMs = Math.max(
    baseDelayMs,
    params.options?.maxDelayMs ?? DEFAULT_SYNC_RETRY_OPTIONS.maxDelayMs,
  );
  const maxRetryAfterWaitMs = Math.max(
    0,
    params.options?.maxRetryAfterWaitMs ?? DEFAULT_SYNC_RETRY_OPTIONS.maxRetryAfterWaitMs,
  );
  const maxTotalDurationMs =
    params.options?.maxTotalDurationMs !== undefined
      ? Math.max(0, params.options.maxTotalDurationMs)
      : undefined;
  const sleepFn = params.options?.sleepFn ?? defaultSleep;
  const randomFn = params.options?.randomFn ?? Math.random;
  const nowFn = params.options?.nowFn ?? Date.now;

  const startedAtMs = nowFn();
  const deadlineMs =
    maxTotalDurationMs !== undefined ? startedAtMs + maxTotalDurationMs : undefined;
  const timeoutOptions: GitHubCallTimeoutOptions = { deadlineMs, nowFn };
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const value = await params.operation(attempt, timeoutOptions);
      return {
        value,
        attemptCount: attempt,
        durationMs: Math.max(0, nowFn() - startedAtMs),
      };
    } catch (error) {
      lastError = error;
      const nowMs = nowFn();
      const classified = classifyGitHubSyncError(error, nowMs);
      const hasRemainingAttempts = attempt < maxAttempts;
      const candidateDelayMs = hasRemainingAttempts
        ? computeSyncRetryDelayMs({
            classified,
            attempt,
            baseDelayMs,
            maxDelayMs,
            maxRetryAfterWaitMs,
            randomFn,
          })
        : null;
      const remainingDeadlineMs = deadlineMs !== undefined ? deadlineMs - nowMs : undefined;
      const fitsDeadline =
        candidateDelayMs !== null &&
        (remainingDeadlineMs === undefined ||
          (remainingDeadlineMs > 0 && candidateDelayMs < remainingDeadlineMs));
      const delayMs = fitsDeadline ? candidateDelayMs : null;

      if (delayMs === null) {
        if (typeof error === 'object' && error !== null) {
          RETRY_EXECUTION_METADATA.set(error, {
            attemptCount: attempt,
            classified,
          });
        }

        const retryDecision = !hasRemainingAttempts
          ? 'retry_budget_exhausted'
          : candidateDelayMs !== null && !fitsDeadline
            ? 'deadline_exceeded'
            : 'not_retrying';

        logger.warn(
          {
            projectId: params.logContext.projectId,
            repositorySelectionId: params.logContext.repositorySelectionId,
            installationId: params.logContext.installationId.toString(),
            syncSource: params.logContext.syncSource,
            deliveryId: params.logContext.deliveryId,
            attempt,
            maxAttempts,
            durationMs: Math.max(0, nowMs - startedAtMs),
            outcome: 'failed',
            errorCategory: classified.category,
            retryable: classified.retryable,
            retryDecision,
            upstreamStatus: classified.upstreamStatus,
            retryAfterMs: classified.retryAfterMs,
          },
          'GitHub repository synchronization attempt failed',
        );

        throw error;
      }

      logger.warn(
        {
          projectId: params.logContext.projectId,
          repositorySelectionId: params.logContext.repositorySelectionId,
          installationId: params.logContext.installationId.toString(),
          syncSource: params.logContext.syncSource,
          deliveryId: params.logContext.deliveryId,
          attempt,
          maxAttempts,
          durationMs: Math.max(0, nowMs - startedAtMs),
          outcome: 'retrying',
          errorCategory: classified.category,
          retryable: classified.retryable,
          retryDecision: 'scheduled_request_retry',
          retryDelayMs: delayMs,
          retryAfterMs: classified.retryAfterMs,
          upstreamStatus: classified.upstreamStatus,
        },
        'Retrying transient GitHub repository synchronization failure',
      );

      await sleepFn(delayMs);
    }
  }

  throw lastError;
}

import type { GitHubSyncFailureCode } from '@shipit/shared';
import { logger } from '../../config/logger.js';
import {
  extractGitHubRateLimitHeaders,
  GitHubApiError,
  redactGitHubSecrets,
} from './github.errors.js';
import type {
  GitHubApiClient,
  GitHubApiResponse,
  GitHubRequestOptions,
} from './github.types.js';

export interface FetchGitHubApiClientOptions {
  readonly baseUrl?: string;
  readonly defaultTimeoutMs?: number;
  readonly fetchFn?: typeof fetch;
}

const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 10_000;
const GITHUB_API_VERSION = '2022-11-28';
const EXACT_JSON_INTEGER_PATTERN = /^-?(?:0|[1-9][0-9]*)$/;

interface JsonReviverContext {
  readonly source?: string;
}

export class GitHubLosslessJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHubLosslessJsonError';
  }
}

export interface ParseLosslessGitHubJsonOptions {
  /**
   * Optional JSON.parse implementation override (e.g., to simulate Node 20
   * runtimes where the third reviver `context` argument is unavailable).
   */
  readonly jsonParse?: typeof JSON.parse;
  /**
   * Enables RFC 8259 lexical integer recovery when `context.source` is
   * unavailable (default: true). Disable to assert fail-closed reviver behavior.
   */
  readonly allowLexicalFallback?: boolean;
}

function isUnsafeJavaScriptInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value);
}

function isJsonNumberChar(ch: string): boolean {
  return (
    (ch >= '0' && ch <= '9') ||
    ch === '-' ||
    ch === '+' ||
    ch === '.' ||
    ch === 'e' ||
    ch === 'E'
  );
}

function rewriteUnsafeJsonIntegersToStrings(rawText: string): string {
  const chunks: string[] = [];
  let sliceStart = 0;
  let i = 0;

  while (i < rawText.length) {
    const ch = rawText.charAt(i);

    if (ch === '"') {
      i += 1;
      while (i < rawText.length) {
        const inner = rawText.charAt(i);
        if (inner === '\\') {
          i += 2;
          continue;
        }
        i += 1;
        if (inner === '"') {
          break;
        }
      }
      continue;
    }

    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const tokenStart = i;
      i += 1;
      while (i < rawText.length && isJsonNumberChar(rawText.charAt(i))) {
        i += 1;
      }

      const token = rawText.slice(tokenStart, i);
      if (EXACT_JSON_INTEGER_PATTERN.test(token) && !Number.isSafeInteger(Number(token))) {
        if (tokenStart > sliceStart) {
          chunks.push(rawText.slice(sliceStart, tokenStart));
        }
        chunks.push(`"${token}"`);
        sliceStart = i;
      }
      continue;
    }

    i += 1;
  }

  if (sliceStart === 0) {
    return rawText;
  }

  chunks.push(rawText.slice(sliceStart));
  return chunks.join('');
}

/**
 * Parses GitHub JSON responses without silently rounding integers outside JavaScript's
 * IEEE-754 safe integer range. Uses ES2024 `JSON.parse` `context.source` when available
 * (Node >=21) and falls back to strict lexical integer recovery on Node 20, failing closed
 * if exact integer digits cannot be recovered.
 */
export function parseLosslessGitHubJson(
  rawText: string,
  options: ParseLosslessGitHubJsonOptions = {},
): unknown {
  const jsonParseImpl = options.jsonParse ?? JSON.parse;
  const allowLexicalFallback = options.allowLexicalFallback ?? true;
  let missingSourceContext = false;

  const reviver = (_key: string, value: unknown, context?: JsonReviverContext): unknown => {
    if (!isUnsafeJavaScriptInteger(value)) {
      return value;
    }

    if (context === undefined || typeof context.source !== 'string') {
      missingSourceContext = true;
      throw new GitHubLosslessJsonError(
        'Cannot losslessly parse unsafe JSON integer because JSON.parse source context is unavailable',
      );
    }

    if (!EXACT_JSON_INTEGER_PATTERN.test(context.source)) {
      throw new GitHubLosslessJsonError(
        'Cannot losslessly recover exact integer precision from non-integer JSON number token',
      );
    }

    return context.source;
  };

  try {
    return jsonParseImpl(rawText, reviver);
  } catch (error) {
    if (!(error instanceof GitHubLosslessJsonError) || !missingSourceContext || !allowLexicalFallback) {
      throw error;
    }
  }

  // Validate strict RFC 8259 JSON syntax before lexical integer quoting on pre-ES2024 runtimes
  jsonParseImpl(rawText);
  const rewritten = rewriteUnsafeJsonIntegersToStrings(rawText);

  const failClosedReviver = (_key: string, value: unknown): unknown => {
    if (isUnsafeJavaScriptInteger(value)) {
      throw new GitHubLosslessJsonError(
        'Cannot losslessly recover exact integer precision for unsafe JSON number without integer source digits',
      );
    }

    return value;
  };

  return jsonParseImpl(rewritten, failClosedReviver);
}

export class FetchGitHubApiClient implements GitHubApiClient {
  private readonly baseUrl: string;
  private readonly defaultTimeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: FetchGitHubApiClientOptions = {}) {
    const rawBaseUrl = (options.baseUrl ?? DEFAULT_GITHUB_API_BASE_URL).replace(/\/+$/, '');
    const parsed = new URL(rawBaseUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('GitHub API base URL must use http:// or https://');
    }

    this.baseUrl = rawBaseUrl;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  public async request<T>(options: GitHubRequestOptions): Promise<GitHubApiResponse<T>> {
    const normalizedPath = options.path.startsWith('/') ? options.path : `/${options.path}`;
    const diagnosticPath = normalizedPath.split('?')[0] ?? normalizedPath;
    const url = `${this.baseUrl}${normalizedPath}`;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${options.bearerToken}`,
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
      'User-Agent': 'ShipIt-GitHub-Integration',
    };

    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const isTimeoutOrAbort = (error: unknown): boolean =>
      error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: options.method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = isTimeoutOrAbort(error);
      logger.warn(
        {
          method: options.method,
          path: diagnosticPath,
          errorName: error instanceof Error ? error.name : 'UnknownError',
          timedOut,
        },
        'GitHub API transport error',
      );
      throw new GitHubApiError(
        timedOut ? 'GitHub API request timed out' : 'GitHub API network request failed',
        502,
        502,
        [options.bearerToken],
        undefined,
        { failureCategory: timedOut ? 'NETWORK_TIMEOUT' : 'CONNECTION_FAILED' },
      );
    }

    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });
    const safeRateLimitHeaders = extractGitHubRateLimitHeaders(responseHeaders);

    let rawText: string;
    try {
      rawText = await response.text();
    } catch (error) {
      const timedOut = isTimeoutOrAbort(error);
      logger.warn(
        {
          method: options.method,
          path: diagnosticPath,
          upstreamStatus: response.status,
          errorName: error instanceof Error ? error.name : 'UnknownError',
          timedOut,
          ...safeRateLimitHeaders,
        },
        'Failed to read GitHub API response stream',
      );
      throw new GitHubApiError(
        timedOut ? 'GitHub API response timed out' : 'Failed to read GitHub API response body',
        response.status >= 400 ? response.status : 502,
        502,
        [options.bearerToken],
        safeRateLimitHeaders,
        { failureCategory: timedOut ? 'NETWORK_TIMEOUT' : 'CONNECTION_FAILED' },
      );
    }

    let parsedBody: unknown = null;
    if (rawText.length > 0) {
      try {
        parsedBody = parseLosslessGitHubJson(rawText);
      } catch (error) {
        if (error instanceof GitHubLosslessJsonError) {
          logger.warn(
            {
              method: options.method,
              path: diagnosticPath,
              upstreamStatus: response.status,
            },
            'Lossless JSON parsing failed for GitHub API response',
          );
          throw new GitHubApiError(
            'Failed to parse GitHub API response losslessly',
            502,
            502,
            [options.bearerToken],
            safeRateLimitHeaders,
            { failureCategory: 'INVALID_UPSTREAM_RESPONSE' },
          );
        }
        parsedBody = rawText;
      }
    }

    if (!response.ok) {
      const upstreamMessage =
        typeof parsedBody === 'object' &&
        parsedBody !== null &&
        'message' in parsedBody &&
        typeof parsedBody.message === 'string'
          ? parsedBody.message
          : `GitHub API returned status ${response.status}`;

      const failureCategory: GitHubSyncFailureCode =
        response.status === 401
          ? 'AUTHENTICATION_FAILED'
          : response.status === 403
            ? 'AUTHORIZATION_FAILED'
            : response.status === 404
              ? 'REPOSITORY_INACCESSIBLE'
              : response.status === 429
                ? 'RATE_LIMITED'
                : response.status >= 500
                  ? 'UPSTREAM_SERVER_ERROR'
                  : 'INVALID_UPSTREAM_RESPONSE';

      throw new GitHubApiError(
        redactGitHubSecrets(upstreamMessage, [options.bearerToken]),
        response.status,
        response.status >= 500 ? 502 : response.status,
        [options.bearerToken],
        safeRateLimitHeaders,
        { failureCategory },
      );
    }

    return {
      status: response.status,
      data: parsedBody as T,
      headers: responseHeaders,
    };
  }
}

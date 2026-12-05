import { GitHubApiError, redactGitHubSecrets } from './github.errors.js';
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

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: options.method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Network error';
      throw new GitHubApiError(
        `GitHub API request failed: ${reason}`,
        502,
        502,
        [options.bearerToken],
      );
    }

    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });

    const rawText = await response.text();
    let parsedBody: unknown = null;
    if (rawText.length > 0) {
      try {
        parsedBody = JSON.parse(rawText) as unknown;
      } catch {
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

      throw new GitHubApiError(
        redactGitHubSecrets(upstreamMessage, [options.bearerToken]),
        response.status,
        response.status >= 500 ? 502 : response.status,
        [options.bearerToken],
      );
    }

    return {
      status: response.status,
      data: parsedBody as T,
      headers: responseHeaders,
    };
  }
}

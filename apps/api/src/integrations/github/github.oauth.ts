import { z } from 'zod';
import {
  GitHubNotConfiguredError,
  GitHubOAuthExchangeError,
  redactGitHubSecrets,
} from './github.errors.js';
import type {
  GitHubAppConfig,
  GitHubOAuthProvider,
  GitHubUserTokenResult,
} from './github.types.js';

const GITHUB_OAUTH_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const DEFAULT_OAUTH_TIMEOUT_MS = 10_000;

const githubTokenSuccessSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().min(1).default('bearer'),
  scope: z.string().optional().default(''),
});

const githubTokenErrorSchema = z.object({
  error: z.string().min(1),
  error_description: z.string().optional(),
});

export interface GitHubOAuthServiceOptions {
  readonly tokenEndpoint?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
}

export class GitHubOAuthService implements GitHubOAuthProvider {
  readonly #config: GitHubAppConfig | null;
  private readonly tokenEndpoint: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(config: GitHubAppConfig | null, options: GitHubOAuthServiceOptions = {}) {
    this.#config = config;
    const rawEndpoint = options.tokenEndpoint ?? GITHUB_OAUTH_TOKEN_URL;
    const parsedUrl = new URL(rawEndpoint);
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new Error('GitHub OAuth token endpoint must use http:// or https://');
    }

    this.tokenEndpoint = rawEndpoint;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  public async exchangeCodeForUserToken(code: string): Promise<GitHubUserTokenResult> {
    if (!this.#config) {
      throw new GitHubNotConfiguredError();
    }

    const secretsToRedact = [this.#config.clientSecret, code];

    let response: Response;
    try {
      response = await this.fetchFn(this.tokenEndpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'ShipIt-GitHub-Integration',
        },
        body: JSON.stringify({
          client_id: this.#config.clientId,
          client_secret: this.#config.clientSecret,
          code,
          redirect_uri: this.#config.callbackUrl,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Network error';
      throw new GitHubOAuthExchangeError(
        `GitHub OAuth token exchange request failed: ${reason}`,
        secretsToRedact,
      );
    }

    const rawText = await response.text();
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText) as unknown;
    } catch {
      throw new GitHubOAuthExchangeError(
        `GitHub OAuth token endpoint returned non-JSON response (status ${response.status})`,
        secretsToRedact,
      );
    }

    if (!response.ok) {
      throw new GitHubOAuthExchangeError(
        `GitHub OAuth token exchange failed with status ${response.status}`,
        secretsToRedact,
      );
    }

    const errorPayload = githubTokenErrorSchema.safeParse(parsedJson);
    if (errorPayload.success) {
      throw new GitHubOAuthExchangeError(
        `GitHub OAuth rejected authorization code (${redactGitHubSecrets(errorPayload.data.error, secretsToRedact)})`,
        secretsToRedact,
      );
    }

    const tokenPayload = githubTokenSuccessSchema.safeParse(parsedJson);
    if (!tokenPayload.success) {
      throw new GitHubOAuthExchangeError(
        'GitHub OAuth token endpoint returned malformed token payload',
        secretsToRedact,
      );
    }

    return {
      accessToken: tokenPayload.data.access_token,
      tokenType: tokenPayload.data.token_type,
      scope: tokenPayload.data.scope,
    };
  }
}

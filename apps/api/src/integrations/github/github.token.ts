import { z } from 'zod';
import {
  gitHubInstallationRepository,
  type GitHubInstallationRepository,
} from '../../repositories/githubInstallation.repository.js';
import { AppError } from '../../utils/errors.js';
import {
  GitHubApiError,
  GitHubInstallationInactiveError,
  GitHubInstallationNotFoundError,
  GitHubInstallationOwnershipError,
  GitHubInstallationPersistenceError,
  GitHubNotConfiguredError,
  mapUpstreamGitHubError,
} from './github.errors.js';
import {
  DEFAULT_GITHUB_HTTP_REQUEST_TIMEOUT_MS,
  resolveRemainingRequestTimeoutMs,
} from './github.sync-reliability.js';
import type {
  GitHubApiClient,
  GitHubAppAuthProvider,
  GitHubCallTimeoutOptions,
  GitHubInstallationAccessToken,
  GitHubInstallationTokenProvider,
} from './github.types.js';

const installationAccessTokenResponseSchema = z.object({
  token: z.string().min(1),
  expires_at: z.string().datetime({ offset: true }),
  permissions: z.record(z.string(), z.string()).optional().default({}),
});

export class GitHubInstallationTokenService implements GitHubInstallationTokenProvider {
  private readonly authProvider: GitHubAppAuthProvider;
  private readonly apiClient: GitHubApiClient;
  private readonly installationRepository: GitHubInstallationRepository;

  constructor(
    authProvider: GitHubAppAuthProvider,
    apiClient: GitHubApiClient,
    installationRepository: GitHubInstallationRepository = gitHubInstallationRepository,
  ) {
    this.authProvider = authProvider;
    this.apiClient = apiClient;
    this.installationRepository = installationRepository;
  }

  /**
   * Generates an unpersisted, short-lived GitHub App installation access token after
   * verifying ShipIt ownership, App identity, and ACTIVE lifecycle state.
   */
  public async createInstallationToken(
    shipitUserId: string,
    installationId: bigint,
    timeoutOptions?: GitHubCallTimeoutOptions,
  ): Promise<GitHubInstallationAccessToken> {
    if (!this.authProvider.isConfigured()) {
      throw new GitHubNotConfiguredError();
    }

    const metadata = this.authProvider.getAppMetadata();

    let installation;
    try {
      installation = await this.installationRepository.findByGitHubInstallationIdAndUserId(
        installationId,
        shipitUserId,
      );
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new GitHubInstallationPersistenceError(
        'Failed to verify GitHub installation before issuing access token',
      );
    }

    if (!installation) {
      throw new GitHubInstallationNotFoundError();
    }

    if (installation.appId !== BigInt(metadata.appId)) {
      throw new GitHubInstallationOwnershipError(
        'GitHub installation does not belong to the configured ShipIt GitHub App',
        'GITHUB_INSTALLATION_APP_MISMATCH',
      );
    }

    if (installation.status !== 'ACTIVE') {
      throw new GitHubInstallationInactiveError(
        'GitHub installation is not active and cannot receive an access token',
      );
    }

    const appJwt = this.authProvider.createAppJwt();

    let response;
    try {
      const timeoutMs = resolveRemainingRequestTimeoutMs(
        timeoutOptions,
        DEFAULT_GITHUB_HTTP_REQUEST_TIMEOUT_MS,
        [appJwt.token],
      );
      response = await this.apiClient.request<unknown>({
        method: 'POST',
        path: `/app/installations/${installationId.toString()}/access_tokens`,
        bearerToken: appJwt.token,
        timeoutMs,
      });
    } catch (error) {
      throw mapUpstreamGitHubError({
        error,
        operation: 'create_installation_token',
        installationId,
        rejectedMessage: 'GitHub rejected installation access token request',
        failedMessage: 'Failed to request GitHub installation access token',
        secretsToRedact: [appJwt.token],
      });
    }

    const parsed = installationAccessTokenResponseSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new GitHubApiError(
        'GitHub installation access token response did not match expected schema',
        response.status,
        502,
        [appJwt.token],
        undefined,
        { failureCategory: 'INVALID_UPSTREAM_RESPONSE' },
      );
    }

    const expiresAt = new Date(parsed.data.expires_at);
    if (Number.isNaN(expiresAt.getTime())) {
      throw new GitHubApiError(
        'GitHub installation access token response contained an invalid expiration timestamp',
        response.status,
        502,
        [appJwt.token, parsed.data.token],
        undefined,
        { failureCategory: 'INVALID_UPSTREAM_RESPONSE' },
      );
    }

    return {
      token: parsed.data.token,
      expiresAt,
      permissions: Object.freeze({ ...parsed.data.permissions }),
      installationId,
    };
  }
}

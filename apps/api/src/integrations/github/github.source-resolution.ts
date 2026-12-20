import { z } from 'zod';
import { AppError, ConflictError, NotFoundError } from '../../utils/errors.js';
import {
  GitHubApiError,
  isGitHubRateLimitError,
  mapUpstreamGitHubError,
  redactGitHubSecrets,
} from './github.errors.js';
import {
  DEFAULT_GITHUB_HTTP_REQUEST_TIMEOUT_MS,
  resolveRemainingRequestTimeoutMs,
} from './github.sync-reliability.js';
import type {
  GitHubApiClient,
  GitHubInstallationTokenProvider,
  GitHubRepositoryDiscoveryProvider,
  GitHubSourceResolutionProvider,
  ResolvedGitHubDeploymentSource,
  ResolveDeploymentSourceParams,
} from './github.types.js';

const githubCommitResolutionSchema = z.object({
  sha: z.string().regex(/^[0-9a-fA-F]{40,64}$/),
  commit: z
    .object({
      message: z.string().nullable().optional().default(null),
    })
    .optional(),
});

function sanitizeCommitMessage(rawMessage: string | null | undefined, token: string): string | null {
  if (!rawMessage) {
    return null;
  }
  const firstLine = rawMessage.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (firstLine.length === 0) {
    return null;
  }
  return redactGitHubSecrets(firstLine, [token]).slice(0, 240);
}

/**
 * Verifies installation-scoped repository access strictly through `/installation/repositories`
 * and resolves the requested Git reference to an immutable commit SHA.
 */
export class GitHubSourceResolutionService implements GitHubSourceResolutionProvider {
  private readonly apiClient: GitHubApiClient;
  private readonly tokenProvider: GitHubInstallationTokenProvider;
  private readonly discoveryService: GitHubRepositoryDiscoveryProvider;

  constructor(
    apiClient: GitHubApiClient,
    tokenProvider: GitHubInstallationTokenProvider,
    discoveryService: GitHubRepositoryDiscoveryProvider,
  ) {
    this.apiClient = apiClient;
    this.tokenProvider = tokenProvider;
    this.discoveryService = discoveryService;
  }

  public async resolveDeploymentSource(
    params: ResolveDeploymentSourceParams,
  ): Promise<ResolvedGitHubDeploymentSource> {
    const tokenResult = await this.tokenProvider.createInstallationToken(
      params.shipitUserId,
      params.installationId,
      params.timeoutOptions,
    );

    // Proof of repository access MUST come exclusively from `/installation/repositories`
    const lookup = this.discoveryService.inspectInstallationRepositoryWithToken
      ? await this.discoveryService.inspectInstallationRepositoryWithToken(
          params.shipitUserId,
          tokenResult,
          params.repositoryId,
          params.timeoutOptions,
        )
      : await this.discoveryService.inspectInstallationRepositoryById(
          params.shipitUserId,
          params.installationId,
          params.repositoryId,
          params.timeoutOptions,
        );

    const repo = lookup.repository;
    if (!repo || repo.id !== params.repositoryId) {
      if (lookup.truncated) {
        throw new GitHubApiError(
          'Unable to verify repository membership because GitHub installation discovery reached its safety cap',
          502,
          502,
          [tokenResult.token],
          undefined,
          { failureCategory: 'DISCOVERY_TRUNCATED' },
        );
      }

      throw new NotFoundError(
        'Selected GitHub repository is not accessible under the linked installation',
        'GITHUB_REPOSITORY_NOT_ACCESSIBLE',
      );
    }

    if (repo.disabled) {
      throw new ConflictError(
        'Selected GitHub repository is disabled and cannot be deployed',
        'GITHUB_REPOSITORY_DISABLED',
      );
    }

    if (repo.archived) {
      throw new ConflictError(
        'Selected GitHub repository is archived and cannot be deployed',
        'GITHUB_REPOSITORY_ARCHIVED',
      );
    }

    const gitRef = params.requestedRef?.trim() || repo.defaultBranch;
    const owner = encodeURIComponent(repo.ownerLogin);
    const repoName = encodeURIComponent(repo.name);
    const encodedRef = encodeURIComponent(gitRef);

    let commitResponse;
    try {
      const timeoutMs = resolveRemainingRequestTimeoutMs(
        params.timeoutOptions,
        DEFAULT_GITHUB_HTTP_REQUEST_TIMEOUT_MS,
        [tokenResult.token],
      );
      commitResponse = await this.apiClient.request<unknown>({
        method: 'GET',
        path: `/repos/${owner}/${repoName}/commits/${encodedRef}`,
        bearerToken: tokenResult.token,
        timeoutMs,
      });
    } catch (error) {
      if (
        error instanceof GitHubApiError &&
        !isGitHubRateLimitError(error) &&
        (error.upstreamStatus === 404 || error.upstreamStatus === 422)
      ) {
        throw new AppError(
          'The requested branch or Git reference could not be resolved in the selected GitHub repository',
          422,
          'INVALID_DEPLOYMENT_GIT_REF',
        );
      }

      throw mapUpstreamGitHubError({
        error,
        operation: 'resolve_deployment_git_ref',
        installationId: params.installationId,
        rejectedMessage: 'GitHub rejected commit resolution request for the selected repository',
        failedMessage: 'Failed to resolve Git reference against GitHub',
        secretsToRedact: [tokenResult.token],
      });
    }

    const parsedCommit = githubCommitResolutionSchema.safeParse(commitResponse.data);
    if (!parsedCommit.success) {
      throw new GitHubApiError(
        'GitHub commit resolution response did not match expected schema',
        commitResponse.status,
        502,
        [tokenResult.token],
        undefined,
        { failureCategory: 'INVALID_UPSTREAM_RESPONSE' },
      );
    }

    return {
      repository: repo,
      gitRef,
      commitSha: parsedCommit.data.sha.toLowerCase(),
      commitMessage: sanitizeCommitMessage(parsedCommit.data.commit?.message, tokenResult.token),
    };
  }
}

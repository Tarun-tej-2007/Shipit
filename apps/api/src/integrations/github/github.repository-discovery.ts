import type {
  GitHubRepositoryDTO,
  ListInstallationRepositoriesQuery,
  PaginatedGitHubRepositoriesResponse,
} from '@shipit/shared';
import { z } from 'zod';
import { GitHubApiError, mapUpstreamGitHubError } from './github.errors.js';
import { githubPositiveBigIntSchema } from './github.identity.js';
import {
  DEFAULT_GITHUB_HTTP_REQUEST_TIMEOUT_MS,
  resolveRemainingRequestTimeoutMs,
} from './github.sync-reliability.js';
import type {
  GitHubApiClient,
  GitHubCallTimeoutOptions,
  GitHubInstallationAccessToken,
  GitHubInstallationRepositoryLookupResult,
  GitHubInstallationTokenProvider,
  GitHubRepositoryDiscoveryProvider,
  GitHubRepositorySummary,
} from './github.types.js';

export const MAX_DISCOVERY_UPSTREAM_PAGES = 20;
export const DISCOVERY_UPSTREAM_PER_PAGE = 100;

const githubRepositoryItemSchema = z.object({
  id: githubPositiveBigIntSchema,
  node_id: z.string().min(1).nullable().optional().default(null),
  name: z.string().min(1),
  full_name: z.string().min(1),
  owner: z.object({
    id: githubPositiveBigIntSchema,
    login: z.string().min(1),
    type: z.enum(['User', 'Organization']),
  }),
  description: z.string().nullable().optional().default(null),
  private: z.boolean(),
  default_branch: z.string().min(1),
  html_url: z.string().url(),
  archived: z.boolean().optional().default(false),
  disabled: z.boolean().optional().default(false),
});

const installationRepositoriesResponseSchema = z.object({
  total_count: z.number().int().nonnegative(),
  repositories: z.array(githubRepositoryItemSchema),
});

const LINK_NEXT_REL_PATTERN = /(?:^|;)\s*rel\s*=\s*(?:"[^"]*\bnext\b[^"]*"|next(?:\s*;|\s*$))/i;
const LINK_URL_PATTERN = /^<([^>]+)>/;

/**
 * Parses the RFC 8288 GitHub `Link` header to extract the next page number for `rel="next"`.
 */
export function parseGitHubNextPageFromLinkHeader(linkHeader: string | undefined): number | null {
  if (!linkHeader || linkHeader.trim().length === 0) {
    return null;
  }

  const segments = linkHeader.split(',');
  for (const rawSegment of segments) {
    const segment = rawSegment.trim();
    if (!LINK_NEXT_REL_PATTERN.test(segment)) {
      continue;
    }

    const urlMatch = LINK_URL_PATTERN.exec(segment);
    const rawUrl = urlMatch?.[1];
    if (!rawUrl) {
      throw new GitHubApiError('Malformed GitHub Link pagination header', 502, 502, [], undefined, {
        failureCategory: 'INVALID_UPSTREAM_RESPONSE',
      });
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, 'https://api.github.com');
    } catch {
      throw new GitHubApiError(
        'Invalid URL in GitHub Link pagination header',
        502,
        502,
        [],
        undefined,
        { failureCategory: 'INVALID_UPSTREAM_RESPONSE' },
      );
    }

    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new GitHubApiError(
        'Invalid URL protocol in GitHub Link pagination header',
        502,
        502,
        [],
        undefined,
        { failureCategory: 'INVALID_UPSTREAM_RESPONSE' },
      );
    }

    const pageParam = parsedUrl.searchParams.get('page');
    if (!pageParam || !/^[1-9][0-9]*$/.test(pageParam)) {
      throw new GitHubApiError(
        'Invalid page parameter in GitHub Link pagination header',
        502,
        502,
        [],
        undefined,
        { failureCategory: 'INVALID_UPSTREAM_RESPONSE' },
      );
    }

    const pageNum = Number(pageParam);
    if (!Number.isSafeInteger(pageNum) || pageNum < 1) {
      throw new GitHubApiError(
        'Out-of-range page parameter in GitHub Link pagination header',
        502,
        502,
        [],
        undefined,
        { failureCategory: 'INVALID_UPSTREAM_RESPONSE' },
      );
    }

    return pageNum;
  }

  return null;
}

function toGitHubRepositoryDTO(repo: GitHubRepositorySummary): GitHubRepositoryDTO {
  return {
    id: repo.id.toString(),
    nodeId: repo.nodeId,
    name: repo.name,
    fullName: repo.fullName,
    ownerLogin: repo.ownerLogin,
    ownerType: repo.ownerType,
    description: repo.description,
    isPrivate: repo.isPrivate,
    defaultBranch: repo.defaultBranch,
    htmlUrl: repo.htmlUrl,
    archived: repo.archived,
    disabled: repo.disabled,
  };
}

function applyRepositoryFilters(
  repositories: readonly GitHubRepositorySummary[],
  query: ListInstallationRepositoriesQuery,
): GitHubRepositorySummary[] {
  const searchTerm = query.search?.toLowerCase();

  return repositories.filter((repo) => {
    if (query.visibility === 'public' && repo.isPrivate) {
      return false;
    }
    if (query.visibility === 'private' && !repo.isPrivate) {
      return false;
    }
    if (!query.includeArchived && repo.archived) {
      return false;
    }
    if (searchTerm) {
      const nameMatch = repo.name.toLowerCase().includes(searchTerm);
      const fullNameMatch = repo.fullName.toLowerCase().includes(searchTerm);
      const descMatch = (repo.description ?? '').toLowerCase().includes(searchTerm);
      if (!nameMatch && !fullNameMatch && !descMatch) {
        return false;
      }
    }
    return true;
  });
}

export interface GitHubRepositoryDiscoveryOptions {
  readonly maxUpstreamPages?: number;
  readonly upstreamPerPage?: number;
}

export class GitHubRepositoryDiscoveryService implements GitHubRepositoryDiscoveryProvider {
  private readonly apiClient: GitHubApiClient;
  private readonly tokenProvider: GitHubInstallationTokenProvider;
  private readonly maxUpstreamPages: number;
  private readonly upstreamPerPage: number;

  constructor(
    apiClient: GitHubApiClient,
    tokenProvider: GitHubInstallationTokenProvider,
    options: GitHubRepositoryDiscoveryOptions = {},
  ) {
    this.apiClient = apiClient;
    this.tokenProvider = tokenProvider;
    this.maxUpstreamPages = options.maxUpstreamPages ?? MAX_DISCOVERY_UPSTREAM_PAGES;
    this.upstreamPerPage = options.upstreamPerPage ?? DISCOVERY_UPSTREAM_PER_PAGE;
  }

  private async fetchInstallationRepositoriesPageCollection(
    shipitUserId: string,
    installationId: bigint,
    targetRepositoryId?: bigint,
    timeoutOptions?: GitHubCallTimeoutOptions,
    preissuedToken?: GitHubInstallationAccessToken,
  ): Promise<{
    repositories: GitHubRepositorySummary[];
    matchedRepository: GitHubRepositorySummary | null;
    truncated: boolean;
    fetchedPages: number;
    upstreamTotalCount: number;
  }> {
    const tokenResult =
      preissuedToken ??
      (await this.tokenProvider.createInstallationToken(
        shipitUserId,
        installationId,
        timeoutOptions,
      ));

    const collected: GitHubRepositorySummary[] = [];
    const seenIds = new Set<bigint>();
    let matchedRepository: GitHubRepositorySummary | null = null;
    let currentPage = 1;
    let fetchedPages = 0;
    let truncated = false;
    let upstreamTotalCount = 0;

    while (fetchedPages < this.maxUpstreamPages) {
      let response;
      try {
        const timeoutMs = resolveRemainingRequestTimeoutMs(
          timeoutOptions,
          DEFAULT_GITHUB_HTTP_REQUEST_TIMEOUT_MS,
          [tokenResult.token],
        );
        response = await this.apiClient.request<unknown>({
          method: 'GET',
          path: `/installation/repositories?per_page=${this.upstreamPerPage}&page=${currentPage}`,
          bearerToken: tokenResult.token,
          timeoutMs,
        });
      } catch (error) {
        throw mapUpstreamGitHubError({
          error,
          operation: 'list_installation_repositories',
          installationId,
          rejectedMessage: 'GitHub rejected repository discovery request for installation',
          failedMessage: 'Failed to retrieve GitHub installation repositories',
          secretsToRedact: [tokenResult.token],
        });
      }

      const parsed = installationRepositoriesResponseSchema.safeParse(response.data);
      if (!parsed.success) {
        throw new GitHubApiError(
          'GitHub /installation/repositories response did not match expected schema',
          response.status,
          502,
          [tokenResult.token],
          undefined,
          { failureCategory: 'INVALID_UPSTREAM_RESPONSE' },
        );
      }

      fetchedPages += 1;
      upstreamTotalCount = parsed.data.total_count;

      for (const repo of parsed.data.repositories) {
        if (seenIds.has(repo.id)) {
          continue;
        }
        seenIds.add(repo.id);
        const summary: GitHubRepositorySummary = {
          id: repo.id,
          nodeId: repo.node_id,
          name: repo.name,
          fullName: repo.full_name,
          ownerLogin: repo.owner.login,
          ownerType: repo.owner.type === 'Organization' ? 'ORGANIZATION' : 'USER',
          description: repo.description,
          isPrivate: repo.private,
          defaultBranch: repo.default_branch,
          htmlUrl: repo.html_url,
          archived: repo.archived,
          disabled: repo.disabled,
        };
        collected.push(summary);

        if (targetRepositoryId !== undefined && summary.id === targetRepositoryId) {
          matchedRepository = summary;
          break;
        }
      }

      if (matchedRepository !== null) {
        truncated = false;
        break;
      }

      let nextFromLink: number | null;
      try {
        nextFromLink = parseGitHubNextPageFromLinkHeader(response.headers.link);
      } catch (error) {
        if (error instanceof GitHubApiError) {
          throw new GitHubApiError(error.message, response.status, 502, [tokenResult.token], undefined, {
            failureCategory: error.failureCategory ?? 'INVALID_UPSTREAM_RESPONSE',
          });
        }
        throw error;
      }

      if (nextFromLink !== null) {
        if (nextFromLink <= currentPage) {
          throw new GitHubApiError(
            'GitHub pagination Link header failed to advance page number',
            response.status,
            502,
            [tokenResult.token],
            undefined,
            { failureCategory: 'INVALID_UPSTREAM_RESPONSE' },
          );
        }

        if (parsed.data.repositories.length === 0 || collected.length >= parsed.data.total_count) {
          truncated = false;
          break;
        }

        if (fetchedPages >= this.maxUpstreamPages) {
          truncated = true;
          break;
        }

        currentPage = nextFromLink;
        continue;
      }

      // If a Link header is present without rel="next", we reached the final page
      if (response.headers.link !== undefined) {
        truncated = false;
        break;
      }

      // Fallback when upstream omits Link headers: check page fullness against total_count
      const mayHaveMore =
        parsed.data.repositories.length === this.upstreamPerPage &&
        collected.length < parsed.data.total_count;

      if (!mayHaveMore) {
        truncated = false;
        break;
      }

      if (fetchedPages >= this.maxUpstreamPages) {
        truncated = true;
        break;
      }

      currentPage += 1;
    }

    return {
      repositories: collected,
      matchedRepository,
      truncated,
      fetchedPages,
      upstreamTotalCount,
    };
  }

  public async inspectInstallationRepositoryById(
    shipitUserId: string,
    installationId: bigint,
    repositoryId: bigint,
    timeoutOptions?: GitHubCallTimeoutOptions,
  ): Promise<GitHubInstallationRepositoryLookupResult> {
    const { matchedRepository, truncated, fetchedPages, upstreamTotalCount } =
      await this.fetchInstallationRepositoriesPageCollection(
        shipitUserId,
        installationId,
        repositoryId,
        timeoutOptions,
      );
    return {
      repository: matchedRepository,
      truncated,
      fetchedPages,
      upstreamTotalCount,
    };
  }

  public async inspectInstallationRepositoryWithToken(
    shipitUserId: string,
    tokenResult: GitHubInstallationAccessToken,
    repositoryId: bigint,
    timeoutOptions?: GitHubCallTimeoutOptions,
  ): Promise<GitHubInstallationRepositoryLookupResult> {
    const { matchedRepository, truncated, fetchedPages, upstreamTotalCount } =
      await this.fetchInstallationRepositoriesPageCollection(
        shipitUserId,
        tokenResult.installationId,
        repositoryId,
        timeoutOptions,
        tokenResult,
      );
    return {
      repository: matchedRepository,
      truncated,
      fetchedPages,
      upstreamTotalCount,
    };
  }

  public async findInstallationRepositoryById(
    shipitUserId: string,
    installationId: bigint,
    repositoryId: bigint,
  ): Promise<GitHubRepositorySummary | null> {
    const lookup = await this.inspectInstallationRepositoryById(
      shipitUserId,
      installationId,
      repositoryId,
    );
    return lookup.repository;
  }

  public async listInstallationRepositories(
    shipitUserId: string,
    installationId: bigint,
    query: ListInstallationRepositoriesQuery,
  ): Promise<PaginatedGitHubRepositoriesResponse> {
    const { repositories, truncated, fetchedPages, upstreamTotalCount } =
      await this.fetchInstallationRepositoriesPageCollection(shipitUserId, installationId);

    const filtered = applyRepositoryFilters(repositories, query);
    const total = filtered.length;
    const totalPages = total === 0 ? 1 : Math.ceil(total / query.limit);
    const skip = (query.page - 1) * query.limit;
    const pageItems = filtered.slice(skip, skip + query.limit).map(toGitHubRepositoryDTO);
    const isBeyondRange = query.page > totalPages;

    return {
      items: pageItems,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages,
        hasNextPage: !isBeyondRange && query.page < totalPages,
        hasPreviousPage: total > 0 && !isBeyondRange && query.page > 1,
      },
      discovery: {
        truncated,
        maxPages: this.maxUpstreamPages,
        fetchedPages,
        upstreamTotalCount,
      },
    };
  }
}

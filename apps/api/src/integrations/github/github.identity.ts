import { z } from 'zod';
import { GitHubApiError, GitHubInstallationOwnershipError } from './github.errors.js';
import type {
  GitHubApiClient,
  GitHubAuthenticatedUser,
  GitHubIdentityVerifier,
  GitHubInstallationRecord,
} from './github.types.js';

const MAX_INSTALLATION_PAGES = 10;
const INSTALLATIONS_PER_PAGE = 100;

const githubUserResponseSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1),
  avatar_url: z.string().url().nullable().optional(),
});

const githubInstallationItemSchema = z.object({
  id: z.number().int().positive(),
  app_id: z.number().int().positive().optional(),
  account: z.object({
    login: z.string().min(1),
    type: z.enum(['User', 'Organization']),
  }),
  repository_selection: z.string().default('selected'),
  target_type: z.string().optional(),
});

const githubUserInstallationsResponseSchema = z.object({
  total_count: z.number().int().nonnegative(),
  installations: z.array(githubInstallationItemSchema),
});

export class GitHubIdentityService implements GitHubIdentityVerifier {
  private readonly apiClient: GitHubApiClient;

  constructor(apiClient: GitHubApiClient) {
    this.apiClient = apiClient;
  }

  public async getAuthenticatedUser(userAccessToken: string): Promise<GitHubAuthenticatedUser> {
    const response = await this.apiClient.request<unknown>({
      method: 'GET',
      path: '/user',
      bearerToken: userAccessToken,
    });

    const parsed = githubUserResponseSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new GitHubApiError(
        'GitHub /user response did not match expected schema',
        response.status,
        502,
        [userAccessToken],
      );
    }

    return {
      id: parsed.data.id,
      login: parsed.data.login,
      avatarUrl: parsed.data.avatar_url ?? null,
    };
  }

  public async listUserInstallations(
    userAccessToken: string,
  ): Promise<GitHubInstallationRecord[]> {
    const allInstallations: GitHubInstallationRecord[] = [];

    for (let page = 1; page <= MAX_INSTALLATION_PAGES; page += 1) {
      const response = await this.apiClient.request<unknown>({
        method: 'GET',
        path: `/user/installations?per_page=${INSTALLATIONS_PER_PAGE}&page=${page}`,
        bearerToken: userAccessToken,
      });

      const parsed = githubUserInstallationsResponseSchema.safeParse(response.data);
      if (!parsed.success) {
        throw new GitHubApiError(
          'GitHub /user/installations response did not match expected schema',
          response.status,
          502,
          [userAccessToken],
        );
      }

      for (const inst of parsed.data.installations) {
        allInstallations.push({
          id: inst.id,
          appId: inst.app_id,
          accountLogin: inst.account.login,
          accountType: inst.account.type,
          repositorySelection: inst.repository_selection,
          targetType: inst.target_type ?? inst.account.type,
        });
      }

      if (
        allInstallations.length >= parsed.data.total_count ||
        parsed.data.installations.length < INSTALLATIONS_PER_PAGE
      ) {
        break;
      }
    }

    return allInstallations;
  }

  public async verifyInstallationOwnership(
    userAccessToken: string,
    installationId: number,
    expectedAppId?: number,
  ): Promise<GitHubInstallationRecord> {
    const installations = await this.listUserInstallations(userAccessToken);
    const matched = installations.find((item) => item.id === installationId);

    if (!matched) {
      throw new GitHubInstallationOwnershipError(
        'Authenticated GitHub user does not own or have access to the specified installation',
        'GITHUB_INSTALLATION_NOT_OWNED',
      );
    }

    if (
      expectedAppId !== undefined &&
      matched.appId !== undefined &&
      matched.appId !== expectedAppId
    ) {
      throw new GitHubInstallationOwnershipError(
        'Specified installation does not belong to the configured ShipIt GitHub App',
        'GITHUB_INSTALLATION_APP_MISMATCH',
      );
    }

    return matched;
  }
}

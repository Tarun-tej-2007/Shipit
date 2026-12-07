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
const MAX_POSTGRES_BIGINT = 9223372036854775807n;
const POSITIVE_INTEGER_STRING_PATTERN = /^[1-9][0-9]*$/;

function parseLosslessGitHubBigInt(val: unknown): bigint | null {
  if (typeof val === 'bigint') {
    return val >= 1n && val <= MAX_POSTGRES_BIGINT ? val : null;
  }

  if (typeof val === 'number') {
    if (!Number.isSafeInteger(val) || val <= 0) {
      return null;
    }
    return BigInt(val);
  }

  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!POSITIVE_INTEGER_STRING_PATTERN.test(trimmed)) {
      return null;
    }
    const parsed = BigInt(trimmed);
    return parsed <= MAX_POSTGRES_BIGINT ? parsed : null;
  }

  return null;
}

export const githubPositiveBigIntSchema = z.unknown().transform((val, ctx): bigint => {
  const parsed = parseLosslessGitHubBigInt(val);
  if (parsed === null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'GitHub ID must be a lossless positive 64-bit integer',
    });
    return z.NEVER;
  }
  return parsed;
});

const githubUserResponseSchema = z.object({
  id: githubPositiveBigIntSchema,
  login: z.string().min(1),
  avatar_url: z.string().url().nullable().optional(),
});

const githubInstallationItemSchema = z.object({
  id: githubPositiveBigIntSchema,
  app_id: githubPositiveBigIntSchema.optional(),
  account: z.object({
    id: githubPositiveBigIntSchema,
    login: z.string().min(1),
    type: z.enum(['User', 'Organization']),
  }),
  repository_selection: z.string().min(1).default('selected'),
  target_type: z.string().min(1).optional(),
  permissions: z.record(z.string(), z.string()).optional().default({}),
  suspended_at: z.string().datetime({ offset: true }).nullable().optional().default(null),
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
          accountId: inst.account.id,
          accountLogin: inst.account.login,
          accountType: inst.account.type,
          repositorySelection: inst.repository_selection,
          targetType: inst.target_type ?? inst.account.type,
          permissions: Object.freeze({ ...inst.permissions }),
          suspendedAt: inst.suspended_at,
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
    installationId: bigint,
    expectedAppId?: number | bigint,
  ): Promise<GitHubInstallationRecord> {
    const installations = await this.listUserInstallations(userAccessToken);
    const matched = installations.find((item) => item.id === installationId);

    if (!matched) {
      throw new GitHubInstallationOwnershipError(
        'Authenticated GitHub user does not own or have access to the specified installation',
        'GITHUB_INSTALLATION_NOT_OWNED',
      );
    }

    if (expectedAppId !== undefined) {
      const normalizedExpectedAppId = parseLosslessGitHubBigInt(expectedAppId);
      if (
        normalizedExpectedAppId === null ||
        (matched.appId !== undefined && matched.appId !== normalizedExpectedAppId)
      ) {
        throw new GitHubInstallationOwnershipError(
          'Specified installation does not belong to the configured ShipIt GitHub App',
          'GITHUB_INSTALLATION_APP_MISMATCH',
        );
      }
    }

    return matched;
  }
}

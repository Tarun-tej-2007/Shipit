import type {
  GitHubAccountType,
  ListInstallationRepositoriesQuery,
  PaginatedGitHubRepositoriesResponse,
} from '@shipit/shared';
import type { GitHubAppConfig, GitHubIntegrationEnv } from '../../config/github.js';

export type { GitHubAppConfig, GitHubIntegrationEnv };

export interface GitHubAppMetadata {
  readonly appId: number;
  readonly appName: string;
  readonly clientId: string;
  readonly callbackUrl: string;
}

export interface GitHubIntegrationStatus {
  readonly configured: boolean;
  readonly appName: string | null;
}

export interface GitHubAppJwt {
  readonly token: string;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
}

export type GitHubHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface GitHubRequestOptions {
  readonly method: GitHubHttpMethod;
  readonly path: string;
  readonly bearerToken: string;
  readonly body?: unknown;
  readonly timeoutMs?: number;
}

export interface GitHubApiResponse<T> {
  readonly status: number;
  readonly data: T;
  readonly headers: Readonly<Record<string, string>>;
}

export interface GitHubInstallationRecord {
  readonly id: bigint;
  readonly appId?: bigint;
  readonly accountId: bigint;
  readonly accountLogin: string;
  readonly accountType: 'User' | 'Organization';
  readonly repositorySelection: string;
  readonly targetType: string;
  readonly permissions: Readonly<Record<string, string>>;
  readonly suspendedAt: string | null;
}

export interface GitHubRepositorySummary {
  readonly id: bigint;
  readonly nodeId: string | null;
  readonly name: string;
  readonly fullName: string;
  readonly ownerLogin: string;
  readonly ownerType: GitHubAccountType;
  readonly description: string | null;
  readonly isPrivate: boolean;
  readonly defaultBranch: string;
  readonly htmlUrl: string;
  readonly archived: boolean;
  readonly disabled: boolean;
}

export interface GitHubInstallationAccessToken {
  readonly token: string;
  readonly expiresAt: Date;
  readonly permissions: Readonly<Record<string, string>>;
  readonly installationId: bigint;
}

export interface GitHubAuthenticatedUser {
  readonly id: bigint;
  readonly login: string;
  readonly avatarUrl: string | null;
}

export interface GitHubUserTokenResult {
  readonly accessToken: string;
  readonly tokenType: string;
  readonly scope: string;
}

export interface GitHubAppAuthProvider {
  isConfigured(): boolean;
  getAppMetadata(): GitHubAppMetadata;
  createAppJwt(now?: Date): GitHubAppJwt;
}

export interface GitHubApiClient {
  request<T>(options: GitHubRequestOptions): Promise<GitHubApiResponse<T>>;
}

export interface GitHubOAuthProvider {
  exchangeCodeForUserToken(code: string): Promise<GitHubUserTokenResult>;
}

export interface GitHubIdentityVerifier {
  getAuthenticatedUser(userAccessToken: string): Promise<GitHubAuthenticatedUser>;
  verifyInstallationOwnership(
    userAccessToken: string,
    installationId: bigint,
    expectedAppId?: number | bigint,
  ): Promise<GitHubInstallationRecord>;
}

export interface GitHubInstallationManager {
  getStatus(): GitHubIntegrationStatus;
  ensureConfigured(): GitHubAppMetadata;
}

export interface GitHubCallTimeoutOptions {
  readonly deadlineMs?: number;
  readonly nowFn?: () => number;
}

export interface GitHubInstallationTokenProvider {
  createInstallationToken(
    shipitUserId: string,
    installationId: bigint,
    timeoutOptions?: GitHubCallTimeoutOptions,
  ): Promise<GitHubInstallationAccessToken>;
}

export interface GitHubInstallationRepositoryLookupResult {
  readonly repository: GitHubRepositorySummary | null;
  readonly truncated: boolean;
  readonly fetchedPages: number;
  readonly upstreamTotalCount: number;
}

export interface GitHubRepositoryDiscoveryProvider {
  listInstallationRepositories(
    shipitUserId: string,
    installationId: bigint,
    query: ListInstallationRepositoriesQuery,
  ): Promise<PaginatedGitHubRepositoriesResponse>;
  findInstallationRepositoryById(
    shipitUserId: string,
    installationId: bigint,
    repositoryId: bigint,
  ): Promise<GitHubRepositorySummary | null>;
  inspectInstallationRepositoryById(
    shipitUserId: string,
    installationId: bigint,
    repositoryId: bigint,
    timeoutOptions?: GitHubCallTimeoutOptions,
  ): Promise<GitHubInstallationRepositoryLookupResult>;
  inspectInstallationRepositoryWithToken?(
    shipitUserId: string,
    tokenResult: GitHubInstallationAccessToken,
    repositoryId: bigint,
    timeoutOptions?: GitHubCallTimeoutOptions,
  ): Promise<GitHubInstallationRepositoryLookupResult>;
}

export interface ResolvedGitHubDeploymentSource {
  readonly repository: GitHubRepositorySummary;
  readonly gitRef: string;
  readonly commitSha: string;
  readonly commitMessage: string | null;
}

export interface ResolveDeploymentSourceParams {
  readonly shipitUserId: string;
  readonly installationId: bigint;
  readonly repositoryId: bigint;
  readonly requestedRef?: string | null;
  readonly timeoutOptions?: GitHubCallTimeoutOptions;
}

export interface GitHubSourceResolutionProvider {
  resolveDeploymentSource(
    params: ResolveDeploymentSourceParams,
  ): Promise<ResolvedGitHubDeploymentSource>;
}

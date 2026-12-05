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
  readonly id: number;
  readonly appId?: number;
  readonly accountLogin: string;
  readonly accountType: 'User' | 'Organization';
  readonly repositorySelection: string;
  readonly targetType: string;
}

export interface GitHubRepositorySummary {
  readonly id: number;
  readonly name: string;
  readonly fullName: string;
  readonly private: boolean;
  readonly defaultBranch: string;
}

export interface GitHubAuthenticatedUser {
  readonly id: number;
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
    installationId: number,
    expectedAppId?: number,
  ): Promise<GitHubInstallationRecord>;
}

export interface GitHubInstallationManager {
  getStatus(): GitHubIntegrationStatus;
  ensureConfigured(): GitHubAppMetadata;
}

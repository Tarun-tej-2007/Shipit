import { env } from '../../config/env.js';
import {
  GITHUB_ENV_KEYS,
  type GitHubAppConfig,
  type GitHubEnvKey,
  type GitHubIntegrationEnv,
  normalizePrivateKey,
  parseGitHubEnv,
} from '../../config/github.js';
import {
  gitHubInstallationRepository,
  type GitHubInstallationRepository,
} from '../../repositories/githubInstallation.repository.js';
import { getRedisClient } from '../../repositories/redis.js';
import { GitHubAppAuthService } from './github.auth.js';
import {
  FetchGitHubApiClient,
  type FetchGitHubApiClientOptions,
  GitHubLosslessJsonError,
  type ParseLosslessGitHubJsonOptions,
  parseLosslessGitHubJson,
} from './github.client.js';
import {
  GitHubApiError,
  GitHubAuthenticationError,
  GitHubConfigurationError,
  GitHubInstallationConflictError,
  GitHubInstallationOwnershipError,
  GitHubInstallationPersistenceError,
  GitHubIntegrationError,
  GitHubNotConfiguredError,
  GitHubOAuthDeniedError,
  GitHubOAuthExchangeError,
  GitHubOAuthStateError,
  redactGitHubSecrets,
} from './github.errors.js';
import { GitHubIdentityService } from './github.identity.js';
import {
  type GitHubCallbackInput,
  GitHubInstallationService,
  type InitiateInstallationResult,
} from './github.installation.js';
import { GitHubOAuthService, type GitHubOAuthServiceOptions } from './github.oauth.js';
import {
  type CreatedGitHubOAuthState,
  DEFAULT_OAUTH_STATE_TTL_SECONDS,
  type GitHubOAuthStatePayload,
  type GitHubOAuthStateStore,
  InMemoryOAuthStateStore,
  RedisOAuthStateStore,
} from './github.state.js';
import type {
  GitHubApiClient,
  GitHubApiResponse,
  GitHubAppAuthProvider,
  GitHubAppJwt,
  GitHubAppMetadata,
  GitHubAuthenticatedUser,
  GitHubHttpMethod,
  GitHubIdentityVerifier,
  GitHubInstallationManager,
  GitHubInstallationRecord,
  GitHubIntegrationStatus,
  GitHubOAuthProvider,
  GitHubRepositorySummary,
  GitHubRequestOptions,
  GitHubUserTokenResult,
} from './github.types.js';

export interface GitHubIntegrationModule {
  readonly isConfigured: boolean;
  readonly authProvider: GitHubAppAuthProvider;
  readonly apiClient: GitHubApiClient;
  readonly oauthProvider: GitHubOAuthProvider;
  readonly identityVerifier: GitHubIdentityVerifier;
  readonly stateStore: GitHubOAuthStateStore;
  readonly installationRepository: GitHubInstallationRepository;
  readonly installationService: GitHubInstallationService;
}

export interface CreateGitHubIntegrationDeps {
  readonly apiClient?: GitHubApiClient;
  readonly clientOptions?: FetchGitHubApiClientOptions;
  readonly oauthProvider?: GitHubOAuthProvider;
  readonly oauthOptions?: GitHubOAuthServiceOptions;
  readonly identityVerifier?: GitHubIdentityVerifier;
  readonly stateStore?: GitHubOAuthStateStore;
  readonly installationRepository?: GitHubInstallationRepository;
}

function createDefaultStateStore(): GitHubOAuthStateStore {
  const redis = getRedisClient();
  if (redis) {
    return new RedisOAuthStateStore(redis);
  }

  return new InMemoryOAuthStateStore(env.isProduction);
}

export function createGitHubIntegration(
  githubEnv: GitHubIntegrationEnv,
  deps: CreateGitHubIntegrationDeps = {},
): GitHubIntegrationModule {
  const authProvider = new GitHubAppAuthService(githubEnv.config);
  const apiClient = deps.apiClient ?? new FetchGitHubApiClient(deps.clientOptions);
  const oauthProvider =
    deps.oauthProvider ?? new GitHubOAuthService(githubEnv.config, deps.oauthOptions);
  const identityVerifier = deps.identityVerifier ?? new GitHubIdentityService(apiClient);
  const stateStore = deps.stateStore ?? createDefaultStateStore();
  const installationRepository = deps.installationRepository ?? gitHubInstallationRepository;
  const installationService = new GitHubInstallationService(
    authProvider,
    apiClient,
    stateStore,
    oauthProvider,
    identityVerifier,
    installationRepository,
  );

  return Object.freeze({
    isConfigured: githubEnv.enabled,
    authProvider,
    apiClient,
    oauthProvider,
    identityVerifier,
    stateStore,
    installationRepository,
    installationService,
  });
}

export const gitHubIntegration = createGitHubIntegration(env.github);

export {
  GITHUB_ENV_KEYS,
  DEFAULT_OAUTH_STATE_TTL_SECONDS,
  normalizePrivateKey,
  parseGitHubEnv,
  GitHubAppAuthService,
  FetchGitHubApiClient,
  GitHubLosslessJsonError,
  parseLosslessGitHubJson,
  GitHubOAuthService,
  GitHubIdentityService,
  GitHubInstallationService,
  RedisOAuthStateStore,
  InMemoryOAuthStateStore,
  GitHubIntegrationError,
  GitHubConfigurationError,
  GitHubNotConfiguredError,
  GitHubAuthenticationError,
  GitHubOAuthStateError,
  GitHubOAuthDeniedError,
  GitHubOAuthExchangeError,
  GitHubInstallationOwnershipError,
  GitHubInstallationConflictError,
  GitHubInstallationPersistenceError,
  GitHubApiError,
  redactGitHubSecrets,
};

export type {
  GitHubEnvKey,
  GitHubAppConfig,
  GitHubIntegrationEnv,
  GitHubAppMetadata,
  GitHubIntegrationStatus,
  GitHubAppJwt,
  GitHubHttpMethod,
  GitHubRequestOptions,
  GitHubApiResponse,
  GitHubInstallationRecord,
  GitHubRepositorySummary,
  GitHubAuthenticatedUser,
  GitHubUserTokenResult,
  GitHubAppAuthProvider,
  GitHubApiClient,
  GitHubOAuthProvider,
  GitHubIdentityVerifier,
  GitHubInstallationManager,
  GitHubOAuthStatePayload,
  CreatedGitHubOAuthState,
  GitHubOAuthStateStore,
  GitHubInstallationRepository,
  InitiateInstallationResult,
  GitHubCallbackInput,
  FetchGitHubApiClientOptions,
  ParseLosslessGitHubJsonOptions,
  GitHubOAuthServiceOptions,
};

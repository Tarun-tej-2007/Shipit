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
import {
  gitHubWebhookRepository,
  type GitHubWebhookRepository,
} from '../../repositories/githubWebhook.repository.js';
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
  extractGitHubRateLimitHeaders,
  GitHubApiError,
  type GitHubRateLimitHeaders,
  isGitHubRateLimitError,
  GitHubAuthenticationError,
  GitHubConfigurationError,
  GitHubInstallationConflictError,
  GitHubInstallationInactiveError,
  GitHubInstallationNotFoundError,
  GitHubInstallationOwnershipError,
  GitHubInstallationPersistenceError,
  GitHubInstallationUninstalledError,
  GitHubIntegrationError,
  GitHubNotConfiguredError,
  GitHubOAuthDeniedError,
  GitHubOAuthExchangeError,
  GitHubOAuthStateError,
  GitHubRateLimitError,
  GitHubWebhookAppMismatchError,
  GitHubWebhookHeaderError,
  GitHubWebhookPayloadError,
  GitHubWebhookSignatureError,
  redactGitHubSecrets,
} from './github.errors.js';
import { GitHubIdentityService, githubPositiveBigIntSchema } from './github.identity.js';
import {
  type GitHubCallbackInput,
  GitHubInstallationService,
  type InitiateInstallationResult,
} from './github.installation.js';
import { GitHubOAuthService, type GitHubOAuthServiceOptions } from './github.oauth.js';
import {
  type GitHubWebhookInput,
  GitHubWebhookService,
  verifyGitHubWebhookSignature,
} from './github.webhook.js';
import {
  DISCOVERY_UPSTREAM_PER_PAGE,
  type GitHubRepositoryDiscoveryOptions,
  GitHubRepositoryDiscoveryService,
  MAX_DISCOVERY_UPSTREAM_PAGES,
  parseGitHubNextPageFromLinkHeader,
} from './github.repository-discovery.js';
import {
  DEFAULT_GITHUB_HTTP_REQUEST_TIMEOUT_MS,
  DEFAULT_SYNC_MAX_DURATION_MS,
  DEFAULT_SYNC_RETRY_OPTIONS,
  STALE_SYNC_IN_PROGRESS_THRESHOLD_MS,
  classifyGitHubSyncError,
  computeSyncRetryDelayMs,
  executeWithSyncRetry,
  getSafeSyncFailureMessage,
  getSyncRetryFailureMetadata,
  isSyncInProgressStale,
  parseGitHubRetryDelayMs,
  parseGitHubSyncFailureCode,
  resolveRemainingRequestTimeoutMs,
  SAFE_SYNC_FAILURE_MESSAGES,
  type ClassifiedGitHubSyncFailure,
  type SyncLogContext,
  type SyncRetryExecutionOptions,
} from './github.sync-reliability.js';
import { GitHubInstallationTokenService } from './github.token.js';
import { GitHubSourceResolutionService } from './github.source-resolution.js';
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
  GitHubCallTimeoutOptions,
  GitHubHttpMethod,
  GitHubIdentityVerifier,
  GitHubInstallationAccessToken,
  GitHubInstallationManager,
  GitHubInstallationRecord,
  GitHubInstallationRepositoryLookupResult,
  GitHubInstallationTokenProvider,
  GitHubIntegrationStatus,
  GitHubOAuthProvider,
  GitHubRepositoryDiscoveryProvider,
  GitHubRepositorySummary,
  GitHubRequestOptions,
  GitHubSourceResolutionProvider,
  GitHubUserTokenResult,
  ResolvedGitHubDeploymentSource,
  ResolveDeploymentSourceParams,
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
  readonly installationTokenService: GitHubInstallationTokenProvider;
  readonly repositoryDiscoveryService: GitHubRepositoryDiscoveryProvider;
  readonly sourceResolutionService: GitHubSourceResolutionProvider;
  readonly webhookRepository: GitHubWebhookRepository;
  readonly webhookService: GitHubWebhookService;
}

export interface CreateGitHubIntegrationDeps {
  readonly apiClient?: GitHubApiClient;
  readonly clientOptions?: FetchGitHubApiClientOptions;
  readonly oauthProvider?: GitHubOAuthProvider;
  readonly oauthOptions?: GitHubOAuthServiceOptions;
  readonly identityVerifier?: GitHubIdentityVerifier;
  readonly stateStore?: GitHubOAuthStateStore;
  readonly installationRepository?: GitHubInstallationRepository;
  readonly installationTokenService?: GitHubInstallationTokenProvider;
  readonly discoveryOptions?: GitHubRepositoryDiscoveryOptions;
  readonly repositoryDiscoveryService?: GitHubRepositoryDiscoveryProvider;
  readonly sourceResolutionService?: GitHubSourceResolutionProvider;
  readonly webhookRepository?: GitHubWebhookRepository;
  readonly syncRetryOptions?: SyncRetryExecutionOptions;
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
  const installationTokenService =
    deps.installationTokenService ??
    new GitHubInstallationTokenService(authProvider, apiClient, installationRepository);
  const repositoryDiscoveryService =
    deps.repositoryDiscoveryService ??
    new GitHubRepositoryDiscoveryService(
      apiClient,
      installationTokenService,
      deps.discoveryOptions,
    );
  const sourceResolutionService =
    deps.sourceResolutionService ??
    new GitHubSourceResolutionService(
      apiClient,
      installationTokenService,
      repositoryDiscoveryService,
    );
  const webhookRepository = deps.webhookRepository ?? gitHubWebhookRepository;
  const webhookService = new GitHubWebhookService(
    githubEnv.config,
    webhookRepository,
    repositoryDiscoveryService,
    deps.syncRetryOptions,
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
    installationTokenService,
    repositoryDiscoveryService,
    sourceResolutionService,
    webhookRepository,
    webhookService,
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
  githubPositiveBigIntSchema,
  GitHubInstallationService,
  GitHubInstallationTokenService,
  GitHubRepositoryDiscoveryService,
  GitHubSourceResolutionService,
  MAX_DISCOVERY_UPSTREAM_PAGES,
  DISCOVERY_UPSTREAM_PER_PAGE,
  parseGitHubNextPageFromLinkHeader,
  GitHubWebhookService,
  verifyGitHubWebhookSignature,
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
  GitHubInstallationInactiveError,
  GitHubInstallationNotFoundError,
  GitHubInstallationUninstalledError,
  GitHubInstallationPersistenceError,
  GitHubRateLimitError,
  DEFAULT_GITHUB_HTTP_REQUEST_TIMEOUT_MS,
  DEFAULT_SYNC_MAX_DURATION_MS,
  DEFAULT_SYNC_RETRY_OPTIONS,
  SAFE_SYNC_FAILURE_MESSAGES,
  STALE_SYNC_IN_PROGRESS_THRESHOLD_MS,
  classifyGitHubSyncError,
  computeSyncRetryDelayMs,
  executeWithSyncRetry,
  getSafeSyncFailureMessage,
  getSyncRetryFailureMetadata,
  isSyncInProgressStale,
  parseGitHubRetryDelayMs,
  parseGitHubSyncFailureCode,
  resolveRemainingRequestTimeoutMs,
  type ClassifiedGitHubSyncFailure,
  type SyncLogContext,
  type SyncRetryExecutionOptions,
  GitHubWebhookSignatureError,
  GitHubWebhookHeaderError,
  GitHubWebhookPayloadError,
  GitHubWebhookAppMismatchError,
  GitHubApiError,
  extractGitHubRateLimitHeaders,
  isGitHubRateLimitError,
  redactGitHubSecrets,
};

export type {
  GitHubEnvKey,
  GitHubAppConfig,
  GitHubCallTimeoutOptions,
  GitHubIntegrationEnv,
  GitHubAppMetadata,
  GitHubIntegrationStatus,
  GitHubAppJwt,
  GitHubHttpMethod,
  GitHubRequestOptions,
  GitHubApiResponse,
  GitHubInstallationRecord,
  GitHubRepositorySummary,
  GitHubInstallationAccessToken,
  GitHubAuthenticatedUser,
  GitHubUserTokenResult,
  GitHubAppAuthProvider,
  GitHubApiClient,
  GitHubOAuthProvider,
  GitHubIdentityVerifier,
  GitHubInstallationManager,
  GitHubInstallationTokenProvider,
  GitHubRepositoryDiscoveryProvider,
  GitHubRepositoryDiscoveryOptions,
  GitHubInstallationRepositoryLookupResult,
  GitHubSourceResolutionProvider,
  ResolvedGitHubDeploymentSource,
  ResolveDeploymentSourceParams,
  GitHubOAuthStatePayload,
  CreatedGitHubOAuthState,
  GitHubOAuthStateStore,
  GitHubInstallationRepository,
  GitHubWebhookRepository,
  GitHubWebhookInput,
  InitiateInstallationResult,
  GitHubCallbackInput,
  FetchGitHubApiClientOptions,
  GitHubRateLimitHeaders,
  ParseLosslessGitHubJsonOptions,
  GitHubOAuthServiceOptions,
};

import type { GitHubVerifiedConnectionDTO } from '@shipit/shared';
import {
  gitHubInstallationRepository,
  type GitHubInstallationRepository,
} from '../../repositories/githubInstallation.repository.js';
import { AppError } from '../../utils/errors.js';
import {
  GitHubInstallationPersistenceError,
  GitHubNotConfiguredError,
  GitHubOAuthDeniedError,
  GitHubOAuthStateError,
} from './github.errors.js';
import type { GitHubOAuthStateStore } from './github.state.js';
import type {
  GitHubApiClient,
  GitHubAppAuthProvider,
  GitHubAppMetadata,
  GitHubIdentityVerifier,
  GitHubInstallationManager,
  GitHubIntegrationStatus,
  GitHubOAuthProvider,
} from './github.types.js';

export interface InitiateInstallationResult {
  readonly redirectUrl: string;
  readonly expiresAt: string;
}

export type GitHubCallbackInput =
  | {
      readonly outcome: 'denied';
      readonly state?: string;
      readonly error: string;
    }
  | {
      readonly outcome: 'authorized';
      readonly code: string;
      readonly state: string;
      readonly installationId: bigint;
      readonly setupAction?: string;
    };

export class GitHubInstallationService implements GitHubInstallationManager {
  private readonly authProvider: GitHubAppAuthProvider;
  private readonly apiClient: GitHubApiClient;
  private readonly stateStore: GitHubOAuthStateStore;
  private readonly oauthProvider: GitHubOAuthProvider;
  private readonly identityVerifier: GitHubIdentityVerifier;
  private readonly installationRepository: GitHubInstallationRepository;

  constructor(
    authProvider: GitHubAppAuthProvider,
    apiClient: GitHubApiClient,
    stateStore: GitHubOAuthStateStore,
    oauthProvider: GitHubOAuthProvider,
    identityVerifier: GitHubIdentityVerifier,
    installationRepository: GitHubInstallationRepository = gitHubInstallationRepository,
  ) {
    this.authProvider = authProvider;
    this.apiClient = apiClient;
    this.stateStore = stateStore;
    this.oauthProvider = oauthProvider;
    this.identityVerifier = identityVerifier;
    this.installationRepository = installationRepository;
  }

  public getStatus(): GitHubIntegrationStatus {
    if (!this.authProvider.isConfigured()) {
      return {
        configured: false,
        appName: null,
      };
    }

    const metadata = this.authProvider.getAppMetadata();
    return {
      configured: true,
      appName: metadata.appName,
    };
  }

  public ensureConfigured(): GitHubAppMetadata {
    if (!this.authProvider.isConfigured()) {
      throw new GitHubNotConfiguredError();
    }
    return this.authProvider.getAppMetadata();
  }

  public getClientBoundary(): GitHubApiClient {
    return this.apiClient;
  }

  public async initiateInstallation(shipitUserId: string): Promise<InitiateInstallationResult> {
    const metadata = this.ensureConfigured();
    const { state, expiresAt } = await this.stateStore.createState(shipitUserId);

    const installUrl = new URL(
      `https://github.com/apps/${encodeURIComponent(metadata.appName)}/installations/new`,
    );
    installUrl.searchParams.set('state', state);

    return {
      redirectUrl: installUrl.toString(),
      expiresAt: expiresAt.toISOString(),
    };
  }

  public async handleOAuthCallback(
    input: GitHubCallbackInput,
  ): Promise<GitHubVerifiedConnectionDTO> {
    const metadata = this.ensureConfigured();

    if (input.outcome === 'denied') {
      if (input.state) {
        await this.stateStore.consumeState(input.state);
      }
      throw new GitHubOAuthDeniedError();
    }

    const consumedState = await this.stateStore.consumeState(input.state);
    if (!consumedState) {
      throw new GitHubOAuthStateError();
    }

    const tokenResult = await this.oauthProvider.exchangeCodeForUserToken(input.code);
    const githubUser = await this.identityVerifier.getAuthenticatedUser(tokenResult.accessToken);
    const verifiedInstallation = await this.identityVerifier.verifyInstallationOwnership(
      tokenResult.accessToken,
      input.installationId,
      metadata.appId,
    );

    try {
      await this.installationRepository.upsertVerifiedInstallation({
        githubInstallationId: verifiedInstallation.id,
        appId: verifiedInstallation.appId ?? BigInt(metadata.appId),
        accountId: verifiedInstallation.accountId,
        accountLogin: verifiedInstallation.accountLogin,
        accountType: verifiedInstallation.accountType === 'Organization' ? 'ORGANIZATION' : 'USER',
        targetType: verifiedInstallation.targetType,
        repositorySelection: verifiedInstallation.repositorySelection,
        permissions: verifiedInstallation.permissions,
        connectedByUserId: consumedState.userId,
        connectedGithubUserId: githubUser.id,
        connectedGithubLogin: githubUser.login,
        suspendedAt: verifiedInstallation.suspendedAt
          ? new Date(verifiedInstallation.suspendedAt)
          : null,
      });
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }

      throw new GitHubInstallationPersistenceError(
        'Failed to persist verified GitHub installation',
      );
    }

    return {
      connected: true,
      shipitUserId: consumedState.userId,
      setupAction: input.setupAction ?? null,
      githubUser: {
        id: githubUser.id.toString(),
        login: githubUser.login,
        avatarUrl: githubUser.avatarUrl,
      },
      installation: {
        id: verifiedInstallation.id.toString(),
        accountLogin: verifiedInstallation.accountLogin,
        accountType: verifiedInstallation.accountType,
        repositorySelection: verifiedInstallation.repositorySelection,
      },
    };
  }
}

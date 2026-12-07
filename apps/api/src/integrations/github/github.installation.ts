import type { GitHubInstallation } from '@prisma/client';
import type { GitHubInstallationDTO, GitHubVerifiedConnectionDTO } from '@shipit/shared';
import {
  gitHubInstallationRepository,
  type GitHubInstallationRepository,
} from '../../repositories/githubInstallation.repository.js';
import { AppError } from '../../utils/errors.js';
import {
  GitHubInstallationNotFoundError,
  GitHubInstallationPersistenceError,
  GitHubInstallationUninstalledError,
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

function toPermissionsRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }

  const normalized: Record<string, string> = {};
  for (const [key, perm] of Object.entries(value)) {
    if (typeof perm === 'string') {
      normalized[key] = perm;
    }
  }
  return normalized;
}

export function toGitHubInstallationDTO(record: GitHubInstallation): GitHubInstallationDTO {
  return {
    id: record.id,
    githubInstallationId: record.githubInstallationId.toString(),
    appId: record.appId.toString(),
    accountId: record.accountId.toString(),
    accountLogin: record.accountLogin,
    accountType: record.accountType,
    targetType: record.targetType,
    repositorySelection: record.repositorySelection,
    permissions: toPermissionsRecord(record.permissions),
    status: record.status,
    connectedByUserId: record.connectedByUserId,
    connectedGithubUserId: record.connectedGithubUserId.toString(),
    connectedGithubLogin: record.connectedGithubLogin,
    suspendedAt: record.suspendedAt ? record.suspendedAt.toISOString() : null,
    disconnectedAt: record.disconnectedAt ? record.disconnectedAt.toISOString() : null,
    uninstalledAt: record.uninstalledAt ? record.uninstalledAt.toISOString() : null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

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

  public async listInstallationsForUser(shipitUserId: string): Promise<GitHubInstallationDTO[]> {
    try {
      const installations = await this.installationRepository.findByUserId(shipitUserId);
      return installations.map(toGitHubInstallationDTO);
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new GitHubInstallationPersistenceError(
        'Failed to retrieve GitHub installations',
      );
    }
  }

  public async getInstallationForUser(
    shipitUserId: string,
    githubInstallationId: bigint,
  ): Promise<GitHubInstallationDTO> {
    let installation: GitHubInstallation | null;
    try {
      installation = await this.installationRepository.findByGitHubInstallationIdAndUserId(
        githubInstallationId,
        shipitUserId,
      );
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new GitHubInstallationPersistenceError(
        'Failed to retrieve GitHub installation',
      );
    }

    if (!installation) {
      throw new GitHubInstallationNotFoundError();
    }

    return toGitHubInstallationDTO(installation);
  }

  public async disconnectInstallationForUser(
    shipitUserId: string,
    githubInstallationId: bigint,
  ): Promise<GitHubInstallationDTO> {
    try {
      const result =
        await this.installationRepository.disconnectByGitHubInstallationIdAndUserId(
          githubInstallationId,
          shipitUserId,
        );

      if (result.outcome === 'not_found') {
        throw new GitHubInstallationNotFoundError();
      }

      if (result.outcome === 'uninstalled') {
        throw new GitHubInstallationUninstalledError();
      }

      return toGitHubInstallationDTO(result.installation);
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new GitHubInstallationPersistenceError(
        'Failed to disconnect GitHub installation',
      );
    }
  }
}

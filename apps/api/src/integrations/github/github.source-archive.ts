import { z } from 'zod';
import { prisma } from '../../repositories/prisma.js';
import {
  GitHubApiError,
  GitHubInstallationInactiveError,
  GitHubNotConfiguredError,
  redactGitHubSecrets,
} from './github.errors.js';
import type {
  GitHubInstallationTokenProvider,
  GitHubRepositoryDiscoveryProvider,
} from './github.types.js';
import { gitHubIntegration } from './index.js';

export class SourceArchiveAcquisitionError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SourceArchiveAcquisitionError';
    this.code = code;
  }
}

export interface AcquireDeploymentSourceArchiveParams {
  readonly projectId: string;
  readonly githubInstallationId: bigint;
  readonly githubRepositoryId: bigint;
  readonly expectedRepositoryFullName: string;
  readonly commitSha: string;
  readonly maxArchiveBytes: number;
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
}

export interface AcquiredSourceArchive {
  readonly archiveBuffer: Buffer;
  readonly resolvedFullName: string;
}

export interface DeploymentProjectSourceBinding {
  readonly projectArchived: boolean;
  readonly installationStatus: string;
  readonly installationAppId: bigint;
  readonly connectedByUserId: string;
  readonly linkedGithubInstallationId: bigint;
  readonly selectedGithubRepositoryId: bigint;
  readonly selectedSyncStatus: string;
}

export interface GitHubSourceArchiveProvider {
  acquireCommitArchive(params: AcquireDeploymentSourceArchiveParams): Promise<AcquiredSourceArchive>;
}

export interface CreateGitHubSourceArchiveServiceDeps {
  readonly tokenProvider?: GitHubInstallationTokenProvider;
  readonly discoveryProvider?: GitHubRepositoryDiscoveryProvider;
  readonly fetchFn?: typeof fetch;
  readonly apiBaseUrl?: string;
  readonly expectedAppId?: number | null;
  readonly loadProjectBinding?: (
    projectId: string,
  ) => Promise<DeploymentProjectSourceBinding | null>;
}

const COMMIT_SHA_SCHEMA = z
  .string()
  .regex(/^[0-9a-f]{40,64}$/i, 'Commit SHA must be a valid hex hash');

const DEFAULT_ARCHIVE_DOWNLOAD_TIMEOUT_MS = 30_000;
const ALLOWED_GITHUB_ARCHIVE_HOSTS = new Set<string>([
  'api.github.com',
  'github.com',
  'codeload.github.com',
]);

async function defaultLoadProjectBinding(
  projectId: string,
): Promise<DeploymentProjectSourceBinding | null> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      archivedAt: true,
      githubInstallationLink: {
        select: {
          githubInstallation: {
            select: {
              githubInstallationId: true,
              status: true,
              appId: true,
              connectedByUserId: true,
            },
          },
        },
      },
      githubRepository: {
        select: {
          githubRepositoryId: true,
          syncStatus: true,
        },
      },
    },
  });

  if (!project || !project.githubInstallationLink || !project.githubRepository) {
    return null;
  }

  return {
    projectArchived: project.archivedAt !== null,
    installationStatus: project.githubInstallationLink.githubInstallation.status,
    installationAppId: project.githubInstallationLink.githubInstallation.appId,
    connectedByUserId: project.githubInstallationLink.githubInstallation.connectedByUserId,
    linkedGithubInstallationId:
      project.githubInstallationLink.githubInstallation.githubInstallationId,
    selectedGithubRepositoryId: project.githubRepository.githubRepositoryId,
    selectedSyncStatus: project.githubRepository.syncStatus,
  };
}

async function readBoundedResponseBuffer(
  response: Response,
  maxBytes: number,
  secretsToRedact: readonly string[],
): Promise<Buffer> {
  const rawContentLength = response.headers.get('content-length');
  if (rawContentLength !== null) {
    const parsedLength = Number.parseInt(rawContentLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new SourceArchiveAcquisitionError(
        'BUILD_SOURCE_ARCHIVE_INVALID',
        `Source archive size exceeds configured limit (${maxBytes} bytes)`,
      );
    }
  }

  if (!response.body) {
    const arr = new Uint8Array(await response.arrayBuffer());
    if (arr.byteLength > maxBytes) {
      throw new SourceArchiveAcquisitionError(
        'BUILD_SOURCE_ARCHIVE_INVALID',
        `Source archive size exceeds configured limit (${maxBytes} bytes)`,
      );
    }
    return Buffer.from(arr);
  }

  const reader = response.body.getReader() as unknown as {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(): Promise<void>;
  };
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    while (true) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      const value = result.value;
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SourceArchiveAcquisitionError(
          'BUILD_SOURCE_ARCHIVE_INVALID',
          `Source archive size exceeds configured limit (${maxBytes} bytes)`,
        );
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof SourceArchiveAcquisitionError) {
      throw error;
    }
    const rawMsg = error instanceof Error ? error.message : 'Failed reading archive stream';
    throw new SourceArchiveAcquisitionError(
      'BUILD_SOURCE_DOWNLOAD_FAILED',
      redactGitHubSecrets(rawMsg, secretsToRedact),
    );
  }

  return Buffer.concat(chunks);
}

export function createGitHubSourceArchiveService(
  deps: CreateGitHubSourceArchiveServiceDeps = {},
): GitHubSourceArchiveProvider {
  const tokenProvider = deps.tokenProvider ?? gitHubIntegration.installationTokenService;
  const discoveryProvider = deps.discoveryProvider ?? gitHubIntegration.repositoryDiscoveryService;
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const apiBaseUrl = (deps.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const apiBaseHost = new URL(apiBaseUrl).host;
  const loadProjectBinding = deps.loadProjectBinding ?? defaultLoadProjectBinding;

  return {
    async acquireCommitArchive(
      params: AcquireDeploymentSourceArchiveParams,
    ): Promise<AcquiredSourceArchive> {
      const parsedSha = COMMIT_SHA_SCHEMA.safeParse(params.commitSha);
      if (!parsedSha.success) {
        throw new SourceArchiveAcquisitionError(
          'BUILD_SOURCE_DOWNLOAD_FAILED',
          'Persisted deployment commit SHA is invalid',
        );
      }

      const binding = await loadProjectBinding(params.projectId);
      if (!binding || binding.projectArchived) {
        throw new SourceArchiveAcquisitionError(
          'BUILD_SOURCE_DOWNLOAD_FAILED',
          'Project does not have an active linked repository installation',
        );
      }

      if (binding.linkedGithubInstallationId !== params.githubInstallationId) {
        throw new SourceArchiveAcquisitionError(
          'BUILD_SOURCE_DOWNLOAD_FAILED',
          'Persisted deployment installation ID does not match project linked installation',
        );
      }

      if (binding.installationStatus !== 'ACTIVE') {
        throw new SourceArchiveAcquisitionError(
          'BUILD_SOURCE_DOWNLOAD_FAILED',
          'Linked GitHub installation is not active',
        );
      }

      if (
        deps.expectedAppId !== undefined &&
        deps.expectedAppId !== null &&
        binding.installationAppId !== BigInt(deps.expectedAppId)
      ) {
        throw new SourceArchiveAcquisitionError(
          'BUILD_SOURCE_DOWNLOAD_FAILED',
          'Linked GitHub installation does not belong to configured GitHub App',
        );
      }

      if (
        binding.selectedGithubRepositoryId !== params.githubRepositoryId ||
        binding.selectedSyncStatus === 'DELETED' ||
        binding.selectedSyncStatus === 'INACCESSIBLE' ||
        binding.selectedSyncStatus === 'INSTALLATION_INACTIVE'
      ) {
        throw new SourceArchiveAcquisitionError(
          'BUILD_SOURCE_DOWNLOAD_FAILED',
          'Persisted deployment repository does not match accessible selected project repository',
        );
      }

      let tokenValue: string;
      try {
        const tokenResult = await tokenProvider.createInstallationToken(
          binding.connectedByUserId,
          params.githubInstallationId,
        );
        tokenValue = tokenResult.token;

        const lookup = discoveryProvider.inspectInstallationRepositoryWithToken
          ? await discoveryProvider.inspectInstallationRepositoryWithToken(
              binding.connectedByUserId,
              tokenResult,
              params.githubRepositoryId,
            )
          : await discoveryProvider.inspectInstallationRepositoryById(
              binding.connectedByUserId,
              params.githubInstallationId,
              params.githubRepositoryId,
            );

        if (
          !lookup.repository ||
          lookup.repository.id !== params.githubRepositoryId ||
          lookup.repository.disabled ||
          lookup.repository.archived
        ) {
          throw new SourceArchiveAcquisitionError(
            'BUILD_SOURCE_DOWNLOAD_FAILED',
            'Deployment repository is no longer accessible or eligible under the GitHub installation',
          );
        }

        const repo = lookup.repository;
        const owner = encodeURIComponent(repo.ownerLogin);
        const repoName = encodeURIComponent(repo.name);
        const encodedSha = encodeURIComponent(parsedSha.data.toLowerCase());
        const tarballUrl = `${apiBaseUrl}/repos/${owner}/${repoName}/tarball/${encodedSha}`;

        const timeoutSignal = AbortSignal.timeout(
          params.timeoutMs ?? DEFAULT_ARCHIVE_DOWNLOAD_TIMEOUT_MS,
        );
        const combinedSignal = params.abortSignal
          ? AbortSignal.any([params.abortSignal, timeoutSignal])
          : timeoutSignal;

        const initialResponse = await fetchFn(tarballUrl, {
          method: 'GET',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${tokenValue}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'ShipIt-Build-Worker',
          },
          redirect: 'manual',
          signal: combinedSignal,
        });

        let archiveResponse = initialResponse;
        if (
          initialResponse.status === 301 ||
          initialResponse.status === 302 ||
          initialResponse.status === 307 ||
          initialResponse.status === 308
        ) {
          const location = initialResponse.headers.get('location');
          if (!location) {
            throw new SourceArchiveAcquisitionError(
              'BUILD_SOURCE_DOWNLOAD_FAILED',
              'GitHub archive redirect omitted target location',
            );
          }
          const redirectUrl = new URL(location);
          const isAllowedHost =
            ALLOWED_GITHUB_ARCHIVE_HOSTS.has(redirectUrl.hostname) ||
            redirectUrl.host === apiBaseHost;
          const isSafeProtocol =
            redirectUrl.protocol === 'https:' ||
            (redirectUrl.host === apiBaseHost && redirectUrl.protocol === 'http:');

          if (!isAllowedHost || !isSafeProtocol) {
            throw new SourceArchiveAcquisitionError(
              'BUILD_SOURCE_DOWNLOAD_FAILED',
              'GitHub archive redirect targeted an untrusted archive host',
            );
          }

          // Strip Authorization header explicitly when following signed archive CDN URL
          archiveResponse = await fetchFn(redirectUrl.toString(), {
            method: 'GET',
            headers: {
              'User-Agent': 'ShipIt-Build-Worker',
            },
            redirect: 'error',
            signal: combinedSignal,
          });
        }

        if (!archiveResponse.ok) {
          throw new SourceArchiveAcquisitionError(
            'BUILD_SOURCE_DOWNLOAD_FAILED',
            `GitHub failed to serve commit archive (status ${archiveResponse.status})`,
          );
        }

        const archiveBuffer = await readBoundedResponseBuffer(
          archiveResponse,
          params.maxArchiveBytes,
          [tokenValue],
        );

        return {
          archiveBuffer,
          resolvedFullName: repo.fullName,
        };
      } catch (error) {
        if (error instanceof SourceArchiveAcquisitionError) {
          throw error;
        }
        if (
          error instanceof GitHubNotConfiguredError ||
          error instanceof GitHubInstallationInactiveError ||
          error instanceof GitHubApiError
        ) {
          throw new SourceArchiveAcquisitionError(
            'BUILD_SOURCE_DOWNLOAD_FAILED',
            redactGitHubSecrets(error.message),
          );
        }
        const message =
          error instanceof Error ? error.message : 'Failed to acquire repository archive';
        throw new SourceArchiveAcquisitionError(
          'BUILD_SOURCE_DOWNLOAD_FAILED',
          redactGitHubSecrets(message),
        );
      }
    },
  };
}

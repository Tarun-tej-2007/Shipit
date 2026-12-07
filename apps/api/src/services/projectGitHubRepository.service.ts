import type {
  ProjectGitHubRepositoryConnectionDTO,
  ProjectGitHubRepositorySyncOutcome,
  ProjectGitHubRepositorySyncResponseDTO,
  ProjectGitHubRepositorySyncStatus,
  SelectedProjectGitHubRepositoryDTO,
} from '@shipit/shared';
import type { ProjectGitHubRepository } from '@prisma/client';
import {
  GitHubApiError,
  gitHubIntegration,
  type GitHubRepositoryDiscoveryProvider,
  type GitHubRepositorySummary,
} from '../integrations/github/index.js';
import {
  projectGitHubRepositoryRepository,
  type ProjectGitHubRepositoryRepository,
} from '../repositories/projectGitHubRepository.repository.js';
import { AppError, ConflictError, NotFoundError } from '../utils/errors.js';

function deriveRepositorySyncStatus(
  repo: GitHubRepositorySummary,
): ProjectGitHubRepositorySyncStatus {
  if (repo.disabled) {
    return 'DISABLED';
  }
  if (repo.archived) {
    return 'ARCHIVED';
  }
  return 'ACTIVE';
}

function toSelectedProjectGitHubRepositoryDTO(
  record: ProjectGitHubRepository,
): SelectedProjectGitHubRepositoryDTO {
  return {
    id: record.githubRepositoryId.toString(),
    name: record.name,
    fullName: record.fullName,
    ownerLogin: record.ownerLogin,
    ownerType: record.ownerType,
    description: record.description,
    isPrivate: record.isPrivate,
    defaultBranch: record.defaultBranch,
    htmlUrl: record.htmlUrl,
    archived: record.archived,
    disabled: record.disabled,
    syncStatus: record.syncStatus,
  };
}

function toProjectGitHubRepositoryConnectionDTO(
  projectId: string,
  record: ProjectGitHubRepository | null,
): ProjectGitHubRepositoryConnectionDTO {
  if (!record) {
    return {
      projectId,
      selected: false,
      repository: null,
      selectedByUserId: null,
      selectedAt: null,
    };
  }

  return {
    projectId: record.projectId,
    selected: true,
    repository: toSelectedProjectGitHubRepositoryDTO(record),
    selectedByUserId: record.selectedByUserId,
    selectedAt: record.lastSyncedAt.toISOString(),
  };
}

function toProjectGitHubRepositorySyncResponseDTO(
  record: ProjectGitHubRepository,
  outcome: ProjectGitHubRepositorySyncOutcome,
): ProjectGitHubRepositorySyncResponseDTO {
  const synced = outcome === 'SYNCED';
  return {
    projectId: record.projectId,
    synced,
    outcome,
    message: synced
      ? 'Repository metadata synchronized successfully'
      : 'Selected repository is no longer accessible under the linked GitHub installation; last known metadata was preserved',
    repository: toSelectedProjectGitHubRepositoryDTO(record),
    selectedByUserId: record.selectedByUserId,
    selectedAt: record.lastSyncedAt.toISOString(),
    lastSyncedAt: record.lastSyncedAt.toISOString(),
  };
}

export interface CreateProjectGitHubRepositoryServiceDeps {
  readonly repository?: ProjectGitHubRepositoryRepository;
  readonly repositoryDiscoveryService?: GitHubRepositoryDiscoveryProvider;
}

export interface ProjectGitHubRepositoryService {
  getSelectedRepository(projectId: string): Promise<ProjectGitHubRepositoryConnectionDTO>;
  selectRepository(
    projectId: string,
    actorUserId: string,
    repositoryId: bigint,
  ): Promise<ProjectGitHubRepositoryConnectionDTO>;
  syncSelectedRepository(
    projectId: string,
    actorUserId: string,
  ): Promise<ProjectGitHubRepositorySyncResponseDTO>;
  clearSelectedRepository(
    projectId: string,
    actorUserId: string,
  ): Promise<ProjectGitHubRepositoryConnectionDTO>;
}

export function createProjectGitHubRepositoryService(
  deps: CreateProjectGitHubRepositoryServiceDeps = {},
): ProjectGitHubRepositoryService {
  const repository = deps.repository ?? projectGitHubRepositoryRepository;
  const discoveryService =
    deps.repositoryDiscoveryService ?? gitHubIntegration.repositoryDiscoveryService;

  return {
    async getSelectedRepository(
      projectId: string,
    ): Promise<ProjectGitHubRepositoryConnectionDTO> {
      try {
        const record = await repository.findByProjectId(projectId);
        return toProjectGitHubRepositoryConnectionDTO(projectId, record);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to retrieve project GitHub repository selection',
          500,
          'PROJECT_GITHUB_OPERATION_FAILED',
        );
      }
    },

    async selectRepository(
      projectId: string,
      actorUserId: string,
      repositoryId: bigint,
    ): Promise<ProjectGitHubRepositoryConnectionDTO> {
      try {
        // Step 1 & 2: Read linked installation context outside any database lock
        const linkedContext = await repository.findLinkedInstallationContext(projectId);
        if (!linkedContext) {
          throw new ConflictError(
            'Project must have a linked GitHub installation before selecting a repository',
            'PROJECT_GITHUB_INSTALLATION_NOT_LINKED',
          );
        }

        if (linkedContext.connectedByUserId !== actorUserId) {
          throw new NotFoundError(
            'GitHub installation not found',
            'GITHUB_INSTALLATION_NOT_FOUND',
          );
        }

        if (linkedContext.status !== 'ACTIVE') {
          throw new ConflictError(
            'Only ACTIVE GitHub installations support selecting a repository',
            'GITHUB_INSTALLATION_NOT_ACTIVE',
          );
        }

        // Step 3: Verify repository membership & fetch authoritative metadata from GitHub
        const verifiedRepo = await discoveryService.findInstallationRepositoryById(
          actorUserId,
          linkedContext.githubInstallationId,
          repositoryId,
        );

        if (!verifiedRepo || verifiedRepo.id !== repositoryId) {
          throw new NotFoundError(
            'GitHub repository is not accessible under the linked installation',
            'GITHUB_REPOSITORY_NOT_ACCESSIBLE',
          );
        }

        // Steps 4-12: Revalidate project, lock installation/link rows, and upsert atomically
        const saved = await repository.selectRepositorySafely({
          projectId,
          actorUserId,
          expectedLinkId: linkedContext.linkId,
          expectedInstallationDbId: linkedContext.installationDbId,
          repository: {
            githubInstallationId: linkedContext.githubInstallationId,
            githubRepositoryId: verifiedRepo.id,
            ownerLogin: verifiedRepo.ownerLogin,
            ownerType: verifiedRepo.ownerType,
            name: verifiedRepo.name,
            fullName: verifiedRepo.fullName,
            description: verifiedRepo.description,
            isPrivate: verifiedRepo.isPrivate,
            defaultBranch: verifiedRepo.defaultBranch,
            htmlUrl: verifiedRepo.htmlUrl,
            archived: verifiedRepo.archived,
            disabled: verifiedRepo.disabled,
            syncStatus: deriveRepositorySyncStatus(verifiedRepo),
          },
        });

        return toProjectGitHubRepositoryConnectionDTO(projectId, saved);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to select GitHub repository for project',
          500,
          'PROJECT_GITHUB_OPERATION_FAILED',
        );
      }
    },

    async syncSelectedRepository(
      projectId: string,
      actorUserId: string,
    ): Promise<ProjectGitHubRepositorySyncResponseDTO> {
      try {
        // Pre-flight read outside any database lock
        const { link, selectedRepository } = await repository.findSyncContext(projectId);
        if (!link) {
          throw new ConflictError(
            'Project must have a linked GitHub installation before synchronizing repository metadata',
            'PROJECT_GITHUB_INSTALLATION_NOT_LINKED',
          );
        }

        if (!selectedRepository) {
          throw new ConflictError(
            'Project does not have a selected GitHub repository to synchronize',
            'PROJECT_GITHUB_REPOSITORY_NOT_SELECTED',
          );
        }

        if (link.connectedByUserId !== actorUserId) {
          throw new NotFoundError(
            'GitHub installation not found',
            'GITHUB_INSTALLATION_NOT_FOUND',
          );
        }

        if (link.status !== 'ACTIVE') {
          throw new ConflictError(
            'Only ACTIVE GitHub installations support synchronizing repository metadata',
            'GITHUB_INSTALLATION_NOT_ACTIVE',
          );
        }

        // Verify membership & fetch authoritative metadata strictly via /installation/repositories
        const lookup = await discoveryService.inspectInstallationRepositoryById(
          actorUserId,
          link.githubInstallationId,
          selectedRepository.githubRepositoryId,
        );

        if (!lookup.repository && lookup.truncated) {
          throw new GitHubApiError(
            'Unable to verify repository membership because installation repository discovery exceeded the page cap',
            502,
            502,
          );
        }

        const outcome: ProjectGitHubRepositorySyncOutcome = lookup.repository
          ? 'SYNCED'
          : 'INACCESSIBLE';

        const updated = await repository.syncRepositorySafely({
          projectId,
          actorUserId,
          expectedRepoRowId: selectedRepository.id,
          expectedLinkId: link.linkId,
          expectedInstallationDbId: link.installationDbId,
          expectedGithubInstallationId: link.githubInstallationId,
          expectedGithubRepositoryId: selectedRepository.githubRepositoryId,
          update: lookup.repository
            ? {
                mode: 'synced',
                repository: {
                  githubInstallationId: link.githubInstallationId,
                  githubRepositoryId: lookup.repository.id,
                  ownerLogin: lookup.repository.ownerLogin,
                  ownerType: lookup.repository.ownerType,
                  name: lookup.repository.name,
                  fullName: lookup.repository.fullName,
                  description: lookup.repository.description,
                  isPrivate: lookup.repository.isPrivate,
                  defaultBranch: lookup.repository.defaultBranch,
                  htmlUrl: lookup.repository.htmlUrl,
                  archived: lookup.repository.archived,
                  disabled: lookup.repository.disabled,
                  syncStatus: deriveRepositorySyncStatus(lookup.repository),
                },
              }
            : { mode: 'inaccessible' },
        });

        return toProjectGitHubRepositorySyncResponseDTO(updated, outcome);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to synchronize project GitHub repository metadata',
          500,
          'PROJECT_GITHUB_OPERATION_FAILED',
        );
      }
    },

    async clearSelectedRepository(
      projectId: string,
      actorUserId: string,
    ): Promise<ProjectGitHubRepositoryConnectionDTO> {
      try {
        await repository.clearSelectionByProjectId(projectId, actorUserId);
        return toProjectGitHubRepositoryConnectionDTO(projectId, null);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to remove project GitHub repository selection',
          500,
          'PROJECT_GITHUB_OPERATION_FAILED',
        );
      }
    },
  };
}

export const projectGitHubRepositoryService = createProjectGitHubRepositoryService();

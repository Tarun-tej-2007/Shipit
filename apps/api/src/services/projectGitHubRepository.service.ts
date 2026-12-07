import type {
  ProjectGitHubRepositoryConnectionDTO,
  ProjectGitHubRepositorySyncStatus,
  SelectedProjectGitHubRepositoryDTO,
} from '@shipit/shared';
import type { ProjectGitHubRepository } from '@prisma/client';
import {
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

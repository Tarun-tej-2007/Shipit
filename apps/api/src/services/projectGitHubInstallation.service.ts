import type { ProjectGitHubConnectionDTO } from '@shipit/shared';
import { toGitHubInstallationDTO } from '../integrations/github/github.installation.js';
import {
  projectGitHubInstallationRepository,
  type ProjectGitHubInstallationRepository,
  type ProjectGitHubInstallationWithDetails,
} from '../repositories/projectGitHubInstallation.repository.js';
import { AppError } from '../utils/errors.js';

function toProjectGitHubConnectionDTO(
  projectId: string,
  link: ProjectGitHubInstallationWithDetails | null,
): ProjectGitHubConnectionDTO {
  if (!link) {
    return {
      projectId,
      connected: false,
      installation: null,
      linkedByUserId: null,
      linkedAt: null,
    };
  }

  return {
    projectId: link.projectId,
    connected: true,
    installation: toGitHubInstallationDTO(link.githubInstallation),
    linkedByUserId: link.linkedByUserId,
    linkedAt: link.createdAt.toISOString(),
  };
}

export function createProjectGitHubInstallationService(
  repository: ProjectGitHubInstallationRepository = projectGitHubInstallationRepository,
) {
  return {
    async getConnection(projectId: string): Promise<ProjectGitHubConnectionDTO> {
      try {
        const link = await repository.findByProjectId(projectId);
        return toProjectGitHubConnectionDTO(projectId, link);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to retrieve project GitHub connection',
          500,
          'PROJECT_GITHUB_OPERATION_FAILED',
        );
      }
    },

    async linkInstallation(
      projectId: string,
      actorUserId: string,
      githubInstallationId: bigint,
    ): Promise<ProjectGitHubConnectionDTO> {
      try {
        const link = await repository.linkInstallationSafely({
          projectId,
          actorUserId,
          githubInstallationId,
        });
        return toProjectGitHubConnectionDTO(projectId, link);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to link GitHub installation to project',
          500,
          'PROJECT_GITHUB_OPERATION_FAILED',
        );
      }
    },

    async unlinkInstallation(
      projectId: string,
      actorUserId: string,
    ): Promise<ProjectGitHubConnectionDTO> {
      try {
        await repository.unlinkInstallationSafely({
          projectId,
          actorUserId,
        });
        return toProjectGitHubConnectionDTO(projectId, null);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        throw new AppError(
          'Failed to unlink GitHub installation from project',
          500,
          'PROJECT_GITHUB_OPERATION_FAILED',
        );
      }
    },
  };
}

export const projectGitHubInstallationService = createProjectGitHubInstallationService();

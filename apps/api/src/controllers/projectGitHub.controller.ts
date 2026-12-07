import type {
  ApiSuccessResponse,
  LinkProjectGitHubInstallationInput,
  ProjectGitHubConnectionDTO,
} from '@shipit/shared';
import type { Request, Response } from 'express';
import { projectGitHubInstallationService } from '../services/projectGitHubInstallation.service.js';
import { UnauthorizedError } from '../utils/errors.js';

function getAuthUserId(req: Request): string {
  if (!req.auth) {
    throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
  }
  return req.auth.userId;
}

function getProjectId(req: Request): string {
  if (!req.projectAuth) {
    throw new UnauthorizedError('Project authorization context missing', 'UNAUTHORIZED');
  }
  return req.projectAuth.projectId;
}

export const projectGitHubController = {
  getConnection: async (req: Request, res: Response): Promise<void> => {
    const projectId = getProjectId(req);
    const connection = await projectGitHubInstallationService.getConnection(projectId);

    const payload: ApiSuccessResponse<ProjectGitHubConnectionDTO> = {
      data: connection,
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },

  linkInstallation: async (req: Request, res: Response): Promise<void> => {
    const actorUserId = getAuthUserId(req);
    const projectId = getProjectId(req);
    const input = req.body as LinkProjectGitHubInstallationInput;
    const githubInstallationId = BigInt(input.installationId);

    const connection = await projectGitHubInstallationService.linkInstallation(
      projectId,
      actorUserId,
      githubInstallationId,
    );

    const payload: ApiSuccessResponse<ProjectGitHubConnectionDTO> = {
      data: connection,
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },

  unlinkInstallation: async (req: Request, res: Response): Promise<void> => {
    const actorUserId = getAuthUserId(req);
    const projectId = getProjectId(req);

    const connection = await projectGitHubInstallationService.unlinkInstallation(
      projectId,
      actorUserId,
    );

    const payload: ApiSuccessResponse<ProjectGitHubConnectionDTO> = {
      data: connection,
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },
};

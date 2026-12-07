import type {
  ApiSuccessResponse,
  LinkProjectGitHubInstallationInput,
  ProjectGitHubConnectionDTO,
  ProjectGitHubRepositoryConnectionDTO,
  ProjectGitHubRepositorySyncResponseDTO,
  SelectProjectGitHubRepositoryInput,
} from '@shipit/shared';
import type { Request, Response } from 'express';
import { projectGitHubInstallationService } from '../services/projectGitHubInstallation.service.js';
import {
  projectGitHubRepositoryService as defaultRepositoryService,
  type ProjectGitHubRepositoryService,
} from '../services/projectGitHubRepository.service.js';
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

export interface CreateProjectGitHubControllerDeps {
  readonly installationService?: typeof projectGitHubInstallationService;
  readonly repositoryService?: ProjectGitHubRepositoryService;
}

export function createProjectGitHubController(deps: CreateProjectGitHubControllerDeps = {}) {
  const installationService = deps.installationService ?? projectGitHubInstallationService;
  const repositoryService = deps.repositoryService ?? defaultRepositoryService;

  return {
    getConnection: async (req: Request, res: Response): Promise<void> => {
      const projectId = getProjectId(req);
      const connection = await installationService.getConnection(projectId);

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

      const connection = await installationService.linkInstallation(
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

      const connection = await installationService.unlinkInstallation(
        projectId,
        actorUserId,
      );

      const payload: ApiSuccessResponse<ProjectGitHubConnectionDTO> = {
        data: connection,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    getSelectedRepository: async (req: Request, res: Response): Promise<void> => {
      const projectId = getProjectId(req);
      const selection = await repositoryService.getSelectedRepository(projectId);

      const payload: ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO> = {
        data: selection,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    selectRepository: async (req: Request, res: Response): Promise<void> => {
      const actorUserId = getAuthUserId(req);
      const projectId = getProjectId(req);
      const input = req.body as SelectProjectGitHubRepositoryInput;
      const repositoryId = BigInt(input.repositoryId);

      const selection = await repositoryService.selectRepository(
        projectId,
        actorUserId,
        repositoryId,
      );

      const payload: ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO> = {
        data: selection,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    clearSelectedRepository: async (req: Request, res: Response): Promise<void> => {
      const actorUserId = getAuthUserId(req);
      const projectId = getProjectId(req);

      const selection = await repositoryService.clearSelectedRepository(projectId, actorUserId);

      const payload: ApiSuccessResponse<ProjectGitHubRepositoryConnectionDTO> = {
        data: selection,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    syncSelectedRepository: async (req: Request, res: Response): Promise<void> => {
      const actorUserId = getAuthUserId(req);
      const projectId = getProjectId(req);

      const result = await repositoryService.syncSelectedRepository(projectId, actorUserId);

      const payload: ApiSuccessResponse<ProjectGitHubRepositorySyncResponseDTO> = {
        data: result,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },
  };
}

export const projectGitHubController = createProjectGitHubController();

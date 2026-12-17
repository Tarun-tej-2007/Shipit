import type {
  ApiSuccessResponse,
  CreateEnvironmentVariableInput,
  CreateProjectEnvironmentInput,
  EnvironmentVariableDTO,
  MessageResponse,
  ProjectDeploymentConfigConnectionDTO,
  ProjectEnvironmentDTO,
  UpdateEnvironmentVariableInput,
  UpdateProjectDeploymentConfigInput,
  UpdateProjectEnvironmentInput,
} from '@shipit/shared';
import type { Request, Response } from 'express';
import {
  projectDeploymentService as defaultDeploymentService,
  type ProjectDeploymentService,
} from '../services/projectDeployment.service.js';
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

export interface CreateProjectDeploymentControllerDeps {
  readonly deploymentService?: ProjectDeploymentService;
}

export function createProjectDeploymentController(
  deps: CreateProjectDeploymentControllerDeps = {},
) {
  const deploymentService = deps.deploymentService ?? defaultDeploymentService;

  return {
    getDeploymentConfig: async (req: Request, res: Response): Promise<void> => {
      const projectId = getProjectId(req);
      const connection = await deploymentService.getDeploymentConfig(projectId);

      const payload: ApiSuccessResponse<ProjectDeploymentConfigConnectionDTO> = {
        data: connection,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    upsertDeploymentConfig: async (req: Request, res: Response): Promise<void> => {
      const actorUserId = getAuthUserId(req);
      const projectId = getProjectId(req);
      const input = req.body as UpdateProjectDeploymentConfigInput;

      const connection = await deploymentService.upsertDeploymentConfig(
        projectId,
        actorUserId,
        input,
      );

      const payload: ApiSuccessResponse<ProjectDeploymentConfigConnectionDTO> = {
        data: connection,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    listEnvironments: async (req: Request, res: Response): Promise<void> => {
      const projectId = getProjectId(req);
      const environments = await deploymentService.listEnvironments(projectId);

      const payload: ApiSuccessResponse<ProjectEnvironmentDTO[]> = {
        data: environments,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    getEnvironment: async (req: Request, res: Response): Promise<void> => {
      const projectId = getProjectId(req);
      const environmentId = req.params.environmentId as string;
      const environment = await deploymentService.getEnvironment(projectId, environmentId);

      const payload: ApiSuccessResponse<ProjectEnvironmentDTO> = {
        data: environment,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    createEnvironment: async (req: Request, res: Response): Promise<void> => {
      const actorUserId = getAuthUserId(req);
      const projectId = getProjectId(req);
      const input = req.body as CreateProjectEnvironmentInput;

      const created = await deploymentService.createEnvironment(projectId, actorUserId, input);

      const payload: ApiSuccessResponse<ProjectEnvironmentDTO> = {
        data: created,
        requestId: req.requestId,
      };
      res.status(201).json(payload);
    },

    initializeDefaultEnvironments: async (req: Request, res: Response): Promise<void> => {
      const actorUserId = getAuthUserId(req);
      const projectId = getProjectId(req);

      const environments = await deploymentService.initializeDefaultEnvironments(
        projectId,
        actorUserId,
      );

      const payload: ApiSuccessResponse<ProjectEnvironmentDTO[]> = {
        data: environments,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    updateEnvironment: async (req: Request, res: Response): Promise<void> => {
      const actorUserId = getAuthUserId(req);
      const projectId = getProjectId(req);
      const environmentId = req.params.environmentId as string;
      const input = req.body as UpdateProjectEnvironmentInput;

      const updated = await deploymentService.updateEnvironment(
        projectId,
        environmentId,
        actorUserId,
        input,
      );

      const payload: ApiSuccessResponse<ProjectEnvironmentDTO> = {
        data: updated,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    deleteEnvironment: async (req: Request, res: Response): Promise<void> => {
      const actorUserId = getAuthUserId(req);
      const projectId = getProjectId(req);
      const environmentId = req.params.environmentId as string;

      await deploymentService.deleteEnvironment(projectId, environmentId, actorUserId);

      const payload: ApiSuccessResponse<MessageResponse> = {
        data: { message: 'Environment deleted successfully' },
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    listEnvironmentVariables: async (req: Request, res: Response): Promise<void> => {
      const projectId = getProjectId(req);
      const environmentId = req.params.environmentId as string;

      const variables = await deploymentService.listEnvironmentVariables(
        projectId,
        environmentId,
      );

      const payload: ApiSuccessResponse<EnvironmentVariableDTO[]> = {
        data: variables,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    createEnvironmentVariable: async (req: Request, res: Response): Promise<void> => {
      const actorUserId = getAuthUserId(req);
      const projectId = getProjectId(req);
      const environmentId = req.params.environmentId as string;
      const input = req.body as CreateEnvironmentVariableInput;

      const created = await deploymentService.createEnvironmentVariable(
        projectId,
        environmentId,
        actorUserId,
        input,
      );

      const payload: ApiSuccessResponse<EnvironmentVariableDTO> = {
        data: created,
        requestId: req.requestId,
      };
      res.status(201).json(payload);
    },

    updateEnvironmentVariable: async (req: Request, res: Response): Promise<void> => {
      const actorUserId = getAuthUserId(req);
      const projectId = getProjectId(req);
      const environmentId = req.params.environmentId as string;
      const variableId = req.params.variableId as string;
      const input = req.body as UpdateEnvironmentVariableInput;

      const updated = await deploymentService.updateEnvironmentVariable(
        projectId,
        environmentId,
        variableId,
        actorUserId,
        input,
      );

      const payload: ApiSuccessResponse<EnvironmentVariableDTO> = {
        data: updated,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    deleteEnvironmentVariable: async (req: Request, res: Response): Promise<void> => {
      const actorUserId = getAuthUserId(req);
      const projectId = getProjectId(req);
      const environmentId = req.params.environmentId as string;
      const variableId = req.params.variableId as string;

      await deploymentService.deleteEnvironmentVariable(
        projectId,
        environmentId,
        variableId,
        actorUserId,
      );

      const payload: ApiSuccessResponse<MessageResponse> = {
        data: { message: 'Environment variable deleted successfully' },
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },
  };
}

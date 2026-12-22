import { pipeline } from 'node:stream/promises';
import {
  type ApiSuccessResponse,
  type CancelProjectDeploymentInput,
  type CreateProjectDeploymentInput,
  type DeploymentArtifactDTO,
  type DeploymentDTO,
  deploymentIdempotencyKeySchema,
  type ListDeploymentEventsQuery,
  type ListProjectDeploymentsQuery,
  type PaginatedDeploymentEventsResponse,
  type PaginatedDeploymentsResponse,
} from '@shipit/shared';
import type { Request, Response } from 'express';
import {
  deploymentService as defaultDeploymentService,
  type DeploymentService,
} from '../services/deployment.service.js';
import {
  deploymentArtifactService as defaultDeploymentArtifactService,
  type DeploymentArtifactService,
} from '../services/deploymentArtifact.service.js';
import { BadRequestError, UnauthorizedError } from '../utils/errors.js';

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

function parseHeaderIdempotencyKey(req: Request): string | undefined {
  const rawHeader = req.get('idempotency-key');
  if (rawHeader === undefined || rawHeader.trim() === '') {
    return undefined;
  }

  const parsed = deploymentIdempotencyKeySchema.safeParse(rawHeader);
  if (!parsed.success) {
    throw new BadRequestError(
      'Invalid Idempotency-Key header format',
      'VALIDATION_ERROR',
      parsed.error.issues.map((issue) => ({
        field: 'idempotencyKey',
        message: issue.message,
      })),
    );
  }

  return parsed.data;
}

export interface CreateDeploymentControllerDeps {
  readonly deploymentLifecycleService?: DeploymentService;
  readonly deploymentArtifactService?: DeploymentArtifactService;
}

export function createDeploymentController(
  deps: CreateDeploymentControllerDeps = {},
) {
  const service = deps.deploymentLifecycleService ?? defaultDeploymentService;
  const artifactService = deps.deploymentArtifactService ?? defaultDeploymentArtifactService;

  return {
    createDeployment: async (req: Request, res: Response): Promise<void> => {
      const actorUserId = getAuthUserId(req);
      const projectId = getProjectId(req);
      const input = req.body as CreateProjectDeploymentInput;
      const headerIdempotencyKey = parseHeaderIdempotencyKey(req);

      const result = await service.createDeployment(
        projectId,
        actorUserId,
        input,
        headerIdempotencyKey,
      );

      const payload: ApiSuccessResponse<DeploymentDTO> = {
        data: result.deployment,
        requestId: req.requestId,
      };
      res.status(result.replayed ? 200 : 201).json(payload);
    },

    listDeployments: async (req: Request, res: Response): Promise<void> => {
      const projectId = getProjectId(req);
      const query = req.query as unknown as ListProjectDeploymentsQuery;

      const paginated = await service.listDeployments(projectId, query);
      const payload: ApiSuccessResponse<PaginatedDeploymentsResponse> = {
        data: paginated,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    listEnvironmentDeployments: async (req: Request, res: Response): Promise<void> => {
      const projectId = getProjectId(req);
      const environmentId = req.params.environmentId as string;
      const query = req.query as unknown as ListProjectDeploymentsQuery;

      const paginated = await service.listEnvironmentDeployments(projectId, environmentId, query);
      const payload: ApiSuccessResponse<PaginatedDeploymentsResponse> = {
        data: paginated,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    getDeployment: async (req: Request, res: Response): Promise<void> => {
      const projectId = getProjectId(req);
      const deploymentId = req.params.deploymentId as string;

      const deployment = await service.getDeployment(projectId, deploymentId);
      const payload: ApiSuccessResponse<DeploymentDTO> = {
        data: deployment,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    listDeploymentEvents: async (req: Request, res: Response): Promise<void> => {
      const projectId = getProjectId(req);
      const deploymentId = req.params.deploymentId as string;
      const query = req.query as unknown as ListDeploymentEventsQuery;

      const events = await service.listDeploymentEvents(projectId, deploymentId, query);
      const payload: ApiSuccessResponse<PaginatedDeploymentEventsResponse> = {
        data: events,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    cancelDeployment: async (req: Request, res: Response): Promise<void> => {
      const actorUserId = getAuthUserId(req);
      const projectId = getProjectId(req);
      const deploymentId = req.params.deploymentId as string;
      const input = (req.body ?? {}) as CancelProjectDeploymentInput;

      const deployment = await service.cancelDeployment(
        projectId,
        deploymentId,
        actorUserId,
        input,
      );

      const payload: ApiSuccessResponse<DeploymentDTO> = {
        data: deployment,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    getDeploymentArtifact: async (req: Request, res: Response): Promise<void> => {
      const projectId = getProjectId(req);
      const deploymentId = req.params.deploymentId as string;

      const artifact = await artifactService.getArtifactMetadata(projectId, deploymentId);
      const payload: ApiSuccessResponse<DeploymentArtifactDTO> = {
        data: artifact,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    },

    downloadDeploymentArtifact: async (req: Request, res: Response): Promise<void> => {
      const projectId = getProjectId(req);
      const deploymentId = req.params.deploymentId as string;

      const opened = await artifactService.openArtifactDownload(projectId, deploymentId);
      const onClose = () => {
        if (!opened.stream.destroyed) {
          opened.stream.destroy();
        }
      };
      req.on('close', onClose);

      res.status(200);
      res.setHeader('Content-Type', opened.contentType);
      res.setHeader('Content-Length', String(opened.contentLength));
      res.setHeader('Content-Disposition', `attachment; filename="${opened.filename}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('ETag', `"${opened.sha256Digest}"`);

      try {
        await pipeline(opened.stream, res);
      } catch (err) {
        if (res.headersSent) {
          if (!res.destroyed) {
            res.destroy();
          }
          return;
        }
        throw err;
      } finally {
        req.off('close', onClose);
      }
    },
  };
}

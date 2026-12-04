import type {
  AddProjectMemberInput,
  ApiSuccessResponse,
  ArchiveProjectResponse,
  CreateProjectInput,
  ListProjectsQuery,
  MessageResponse,
  PaginatedProjectsResponse,
  ProjectDetailDTO,
  ProjectMemberDTO,
  UpdateProjectInput,
  UpdateProjectMemberRoleInput,
} from '@shipit/shared';
import type { Request, Response } from 'express';
import { projectService } from '../services/project.service.js';
import { UnauthorizedError } from '../utils/errors.js';

function getAuthUserId(req: Request): string {
  if (!req.auth) {
    throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
  }
  return req.auth.userId;
}

function getProjectContext(req: Request) {
  if (!req.projectAuth) {
    throw new UnauthorizedError('Project authorization context missing', 'UNAUTHORIZED');
  }
  return req.projectAuth;
}

export const projectController = {
  create: async (req: Request, res: Response): Promise<void> => {
    const userId = getAuthUserId(req);
    const input = req.body as CreateProjectInput;
    const project = await projectService.createProject(userId, input);

    const payload: ApiSuccessResponse<ProjectDetailDTO> = {
      data: project,
      requestId: req.requestId,
    };
    res.status(201).json(payload);
  },

  list: async (req: Request, res: Response): Promise<void> => {
    const userId = getAuthUserId(req);
    const query = req.query as unknown as ListProjectsQuery;
    const projects = await projectService.listProjects(userId, query);

    const payload: ApiSuccessResponse<PaginatedProjectsResponse> = {
      data: projects,
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },

  getById: async (req: Request, res: Response): Promise<void> => {
    const { projectId, role } = getProjectContext(req);
    const project = await projectService.getProjectById(projectId, role);

    const payload: ApiSuccessResponse<ProjectDetailDTO> = {
      data: project,
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },

  update: async (req: Request, res: Response): Promise<void> => {
    const { projectId, role } = getProjectContext(req);
    const input = req.body as UpdateProjectInput;
    const project = await projectService.updateProject(projectId, role, input);

    const payload: ApiSuccessResponse<ProjectDetailDTO> = {
      data: project,
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },

  archive: async (req: Request, res: Response): Promise<void> => {
    const { projectId } = getProjectContext(req);
    const result = await projectService.archiveProject(projectId);

    const payload: ApiSuccessResponse<ArchiveProjectResponse> = {
      data: result,
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },

  listMembers: async (req: Request, res: Response): Promise<void> => {
    const { projectId } = getProjectContext(req);
    const members = await projectService.listMembers(projectId);

    const payload: ApiSuccessResponse<ProjectMemberDTO[]> = {
      data: members,
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },

  addMember: async (req: Request, res: Response): Promise<void> => {
    const actorUserId = getAuthUserId(req);
    const { projectId, role } = getProjectContext(req);
    const input = req.body as AddProjectMemberInput;
    const member = await projectService.addMember(projectId, actorUserId, role, input);

    const payload: ApiSuccessResponse<ProjectMemberDTO> = {
      data: member,
      requestId: req.requestId,
    };
    res.status(201).json(payload);
  },

  updateMemberRole: async (req: Request, res: Response): Promise<void> => {
    const actorUserId = getAuthUserId(req);
    const { projectId } = getProjectContext(req);
    const memberUserId = req.params.memberUserId;
    if (!memberUserId) {
      throw new UnauthorizedError('Missing member user ID', 'MISSING_MEMBER_ID');
    }
    const input = req.body as UpdateProjectMemberRoleInput;
    const updated = await projectService.updateMemberRole(
      projectId,
      actorUserId,
      memberUserId,
      input,
    );

    const payload: ApiSuccessResponse<ProjectMemberDTO> = {
      data: updated,
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },

  removeMember: async (req: Request, res: Response): Promise<void> => {
    const actorUserId = getAuthUserId(req);
    const { projectId } = getProjectContext(req);
    const memberUserId = req.params.memberUserId;
    if (!memberUserId) {
      throw new UnauthorizedError('Missing member user ID', 'MISSING_MEMBER_ID');
    }
    await projectService.removeMember(projectId, actorUserId, memberUserId);

    const payload: ApiSuccessResponse<MessageResponse> = {
      data: { message: 'Member removed from project' },
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },
};

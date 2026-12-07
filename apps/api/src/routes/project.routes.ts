import {
  addProjectMemberSchema,
  createProjectSchema,
  linkProjectGitHubInstallationSchema,
  listProjectsQuerySchema,
  projectIdParamSchema,
  projectMemberParamsSchema,
  updateProjectMemberRoleSchema,
  updateProjectSchema,
} from '@shipit/shared';
import { Router } from 'express';
import { projectController } from '../controllers/project.controller.js';
import { projectGitHubController } from '../controllers/projectGitHub.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { requireProjectPermission } from '../middleware/projectAuth.js';
import { validateRequest } from '../middleware/validate.js';
import { asyncHandler } from '../utils/asyncHandler.js';

export const projectRouter = Router();

projectRouter.use(requireAuth);

projectRouter.post(
  '/',
  validateRequest({ body: createProjectSchema }),
  asyncHandler(projectController.create),
);

projectRouter.get(
  '/',
  validateRequest({ query: listProjectsQuerySchema }),
  asyncHandler(projectController.list),
);

projectRouter.get(
  '/:projectId',
  validateRequest({ params: projectIdParamSchema }),
  requireProjectPermission('project:read'),
  asyncHandler(projectController.getById),
);

projectRouter.patch(
  '/:projectId',
  validateRequest({ params: projectIdParamSchema, body: updateProjectSchema }),
  requireProjectPermission('project:update'),
  asyncHandler(projectController.update),
);

projectRouter.delete(
  '/:projectId',
  validateRequest({ params: projectIdParamSchema }),
  requireProjectPermission('project:delete'),
  asyncHandler(projectController.archive),
);

projectRouter.get(
  '/:projectId/members',
  validateRequest({ params: projectIdParamSchema }),
  requireProjectPermission('member:read'),
  asyncHandler(projectController.listMembers),
);

projectRouter.post(
  '/:projectId/members',
  validateRequest({ params: projectIdParamSchema, body: addProjectMemberSchema }),
  requireProjectPermission('member:manage'),
  asyncHandler(projectController.addMember),
);

projectRouter.patch(
  '/:projectId/members/:memberUserId',
  validateRequest({
    params: projectMemberParamsSchema,
    body: updateProjectMemberRoleSchema,
  }),
  requireProjectPermission('member:manage'),
  asyncHandler(projectController.updateMemberRole),
);

projectRouter.delete(
  '/:projectId/members/:memberUserId',
  validateRequest({ params: projectMemberParamsSchema }),
  requireProjectPermission('member:manage'),
  asyncHandler(projectController.removeMember),
);

projectRouter.get(
  '/:projectId/github',
  validateRequest({ params: projectIdParamSchema }),
  requireProjectPermission('github:read', { hideAccessDeniedAsNotFound: true }),
  asyncHandler(projectGitHubController.getConnection),
);

projectRouter.put(
  '/:projectId/github/installation',
  validateRequest({
    params: projectIdParamSchema,
    body: linkProjectGitHubInstallationSchema,
  }),
  requireProjectPermission('github:manage', { hideAccessDeniedAsNotFound: true }),
  asyncHandler(projectGitHubController.linkInstallation),
);

projectRouter.delete(
  '/:projectId/github/installation',
  validateRequest({ params: projectIdParamSchema }),
  requireProjectPermission('github:manage', { hideAccessDeniedAsNotFound: true }),
  asyncHandler(projectGitHubController.unlinkInstallation),
);

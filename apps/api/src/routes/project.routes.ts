import {
  addProjectMemberSchema,
  cancelProjectDeploymentSchema,
  createEnvironmentVariableSchema,
  createProjectDeploymentSchema,
  createProjectEnvironmentSchema,
  createProjectSchema,
  linkProjectGitHubInstallationSchema,
  listDeploymentEventsQuerySchema,
  listProjectDeploymentsQuerySchema,
  listProjectsQuerySchema,
  projectDeploymentParamsSchema,
  projectEnvironmentParamsSchema,
  projectEnvironmentVariableParamsSchema,
  projectIdParamSchema,
  projectMemberParamsSchema,
  selectProjectGitHubRepositorySchema,
  updateEnvironmentVariableSchema,
  updateProjectDeploymentConfigSchema,
  updateProjectEnvironmentSchema,
  updateProjectMemberRoleSchema,
  updateProjectSchema,
} from '@shipit/shared';
import { Router } from 'express';
import { createDeploymentController } from '../controllers/deployment.controller.js';
import { projectController } from '../controllers/project.controller.js';
import { createProjectDeploymentController } from '../controllers/projectDeployment.controller.js';
import { createProjectGitHubController } from '../controllers/projectGitHub.controller.js';
import type {
  GitHubRepositoryDiscoveryProvider,
  GitHubSourceResolutionProvider,
} from '../integrations/github/index.js';
import { requireAuth } from '../middleware/auth.js';
import { requireProjectPermission } from '../middleware/projectAuth.js';
import { validateRequest } from '../middleware/validate.js';
import { createDeploymentService, type DeploymentService } from '../services/deployment.service.js';
import type { DeploymentArtifactService } from '../services/deploymentArtifact.service.js';
import type { ProjectDeploymentService } from '../services/projectDeployment.service.js';
import {
  createProjectGitHubRepositoryService,
  type ProjectGitHubRepositoryService,
} from '../services/projectGitHubRepository.service.js';
import { asyncHandler } from '../utils/asyncHandler.js';

export interface CreateProjectRouterOptions {
  readonly gitHubRepositoryDiscoveryService?: GitHubRepositoryDiscoveryProvider;
  readonly gitHubSourceResolutionService?: GitHubSourceResolutionProvider;
  readonly projectGitHubRepositoryService?: ProjectGitHubRepositoryService;
  readonly projectDeploymentService?: ProjectDeploymentService;
  readonly deploymentService?: DeploymentService;
  readonly deploymentArtifactService?: DeploymentArtifactService;
}

export function createProjectRouter(options: CreateProjectRouterOptions = {}): Router {
  const router = Router();
  const repositoryService =
    options.projectGitHubRepositoryService ??
    (options.gitHubRepositoryDiscoveryService
      ? createProjectGitHubRepositoryService({
          repositoryDiscoveryService: options.gitHubRepositoryDiscoveryService,
        })
      : undefined);
  const projectGitHub = createProjectGitHubController({ repositoryService });
  const projectDeployment = createProjectDeploymentController({
    deploymentService: options.projectDeploymentService,
  });
  const deploymentLifecycleService =
    options.deploymentService ??
    (options.gitHubSourceResolutionService
      ? createDeploymentService({ sourceResolver: options.gitHubSourceResolutionService })
      : undefined);
  const deployments = createDeploymentController({
    deploymentLifecycleService,
    deploymentArtifactService: options.deploymentArtifactService,
  });

  router.use(requireAuth);

  router.post(
    '/',
    validateRequest({ body: createProjectSchema }),
    asyncHandler(projectController.create),
  );

  router.get(
    '/',
    validateRequest({ query: listProjectsQuerySchema }),
    asyncHandler(projectController.list),
  );

  router.get(
    '/:projectId',
    validateRequest({ params: projectIdParamSchema }),
    requireProjectPermission('project:read'),
    asyncHandler(projectController.getById),
  );

  router.patch(
    '/:projectId',
    validateRequest({ params: projectIdParamSchema, body: updateProjectSchema }),
    requireProjectPermission('project:update'),
    asyncHandler(projectController.update),
  );

  router.delete(
    '/:projectId',
    validateRequest({ params: projectIdParamSchema }),
    requireProjectPermission('project:delete'),
    asyncHandler(projectController.archive),
  );

  router.get(
    '/:projectId/members',
    validateRequest({ params: projectIdParamSchema }),
    requireProjectPermission('member:read'),
    asyncHandler(projectController.listMembers),
  );

  router.post(
    '/:projectId/members',
    validateRequest({ params: projectIdParamSchema, body: addProjectMemberSchema }),
    requireProjectPermission('member:manage'),
    asyncHandler(projectController.addMember),
  );

  router.patch(
    '/:projectId/members/:memberUserId',
    validateRequest({
      params: projectMemberParamsSchema,
      body: updateProjectMemberRoleSchema,
    }),
    requireProjectPermission('member:manage'),
    asyncHandler(projectController.updateMemberRole),
  );

  router.delete(
    '/:projectId/members/:memberUserId',
    validateRequest({ params: projectMemberParamsSchema }),
    requireProjectPermission('member:manage'),
    asyncHandler(projectController.removeMember),
  );

  router.get(
    '/:projectId/github',
    validateRequest({ params: projectIdParamSchema }),
    requireProjectPermission('github:read', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectGitHub.getConnection),
  );

  router.put(
    '/:projectId/github/installation',
    validateRequest({
      params: projectIdParamSchema,
      body: linkProjectGitHubInstallationSchema,
    }),
    requireProjectPermission('github:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectGitHub.linkInstallation),
  );

  router.delete(
    '/:projectId/github/installation',
    validateRequest({ params: projectIdParamSchema }),
    requireProjectPermission('github:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectGitHub.unlinkInstallation),
  );

  router.get(
    '/:projectId/github/repository',
    validateRequest({ params: projectIdParamSchema }),
    requireProjectPermission('github:read', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectGitHub.getSelectedRepository),
  );

  router.put(
    '/:projectId/github/repository',
    validateRequest({
      params: projectIdParamSchema,
      body: selectProjectGitHubRepositorySchema,
    }),
    requireProjectPermission('github:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectGitHub.selectRepository),
  );

  router.delete(
    '/:projectId/github/repository',
    validateRequest({ params: projectIdParamSchema }),
    requireProjectPermission('github:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectGitHub.clearSelectedRepository),
  );

  router.post(
    '/:projectId/github/repository/sync',
    validateRequest({ params: projectIdParamSchema }),
    requireProjectPermission('github:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectGitHub.syncSelectedRepository),
  );

  router.get(
    '/:projectId/deployment-config',
    validateRequest({ params: projectIdParamSchema }),
    requireProjectPermission('deployment:read', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectDeployment.getDeploymentConfig),
  );

  router.put(
    '/:projectId/deployment-config',
    validateRequest({
      params: projectIdParamSchema,
      body: updateProjectDeploymentConfigSchema,
    }),
    requireProjectPermission('deployment:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectDeployment.upsertDeploymentConfig),
  );

  router.patch(
    '/:projectId/deployment-config',
    validateRequest({
      params: projectIdParamSchema,
      body: updateProjectDeploymentConfigSchema,
    }),
    requireProjectPermission('deployment:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectDeployment.upsertDeploymentConfig),
  );

  router.get(
    '/:projectId/environments',
    validateRequest({ params: projectIdParamSchema }),
    requireProjectPermission('deployment:read', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectDeployment.listEnvironments),
  );

  router.post(
    '/:projectId/environments/defaults',
    validateRequest({ params: projectIdParamSchema }),
    requireProjectPermission('deployment:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectDeployment.initializeDefaultEnvironments),
  );

  router.post(
    '/:projectId/environments',
    validateRequest({
      params: projectIdParamSchema,
      body: createProjectEnvironmentSchema,
    }),
    requireProjectPermission('deployment:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectDeployment.createEnvironment),
  );

  router.get(
    '/:projectId/environments/:environmentId',
    validateRequest({ params: projectEnvironmentParamsSchema }),
    requireProjectPermission('deployment:read', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectDeployment.getEnvironment),
  );

  router.patch(
    '/:projectId/environments/:environmentId',
    validateRequest({
      params: projectEnvironmentParamsSchema,
      body: updateProjectEnvironmentSchema,
    }),
    requireProjectPermission('deployment:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectDeployment.updateEnvironment),
  );

  router.delete(
    '/:projectId/environments/:environmentId',
    validateRequest({ params: projectEnvironmentParamsSchema }),
    requireProjectPermission('deployment:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectDeployment.deleteEnvironment),
  );

  router.get(
    '/:projectId/environments/:environmentId/variables',
    validateRequest({ params: projectEnvironmentParamsSchema }),
    requireProjectPermission('deployment:read', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectDeployment.listEnvironmentVariables),
  );

  router.post(
    '/:projectId/environments/:environmentId/variables',
    validateRequest({
      params: projectEnvironmentParamsSchema,
      body: createEnvironmentVariableSchema,
    }),
    requireProjectPermission('deployment:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectDeployment.createEnvironmentVariable),
  );

  router.patch(
    '/:projectId/environments/:environmentId/variables/:variableId',
    validateRequest({
      params: projectEnvironmentVariableParamsSchema,
      body: updateEnvironmentVariableSchema,
    }),
    requireProjectPermission('deployment:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectDeployment.updateEnvironmentVariable),
  );

  router.delete(
    '/:projectId/environments/:environmentId/variables/:variableId',
    validateRequest({ params: projectEnvironmentVariableParamsSchema }),
    requireProjectPermission('deployment:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(projectDeployment.deleteEnvironmentVariable),
  );

  router.get(
    '/:projectId/environments/:environmentId/deployments',
    validateRequest({
      params: projectEnvironmentParamsSchema,
      query: listProjectDeploymentsQuerySchema,
    }),
    requireProjectPermission('deployment:read', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(deployments.listEnvironmentDeployments),
  );

  router.get(
    '/:projectId/deployments',
    validateRequest({
      params: projectIdParamSchema,
      query: listProjectDeploymentsQuerySchema,
    }),
    requireProjectPermission('deployment:read', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(deployments.listDeployments),
  );

  router.post(
    '/:projectId/deployments',
    validateRequest({
      params: projectIdParamSchema,
      body: createProjectDeploymentSchema,
    }),
    requireProjectPermission('deployment:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(deployments.createDeployment),
  );

  router.get(
    '/:projectId/deployments/:deploymentId',
    validateRequest({ params: projectDeploymentParamsSchema }),
    requireProjectPermission('deployment:read', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(deployments.getDeployment),
  );

  router.get(
    '/:projectId/deployments/:deploymentId/events',
    validateRequest({
      params: projectDeploymentParamsSchema,
      query: listDeploymentEventsQuerySchema,
    }),
    requireProjectPermission('deployment:read', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(deployments.listDeploymentEvents),
  );

  router.get(
    '/:projectId/deployments/:deploymentId/artifact',
    validateRequest({ params: projectDeploymentParamsSchema }),
    requireProjectPermission('deployment:read', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(deployments.getDeploymentArtifact),
  );

  router.get(
    '/:projectId/deployments/:deploymentId/artifact/download',
    validateRequest({ params: projectDeploymentParamsSchema }),
    requireProjectPermission('deployment:read', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(deployments.downloadDeploymentArtifact),
  );

  router.post(
    '/:projectId/deployments/:deploymentId/cancel',
    validateRequest({
      params: projectDeploymentParamsSchema,
      body: cancelProjectDeploymentSchema,
    }),
    requireProjectPermission('deployment:manage', { hideAccessDeniedAsNotFound: true }),
    asyncHandler(deployments.cancelDeployment),
  );

  return router;
}

export const projectRouter = createProjectRouter();

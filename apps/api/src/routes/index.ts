import { Router } from 'express';
import {
  type GitHubInstallationService,
  gitHubIntegration,
  type GitHubRepositoryDiscoveryProvider,
  type GitHubSourceResolutionProvider,
  type GitHubWebhookService,
} from '../integrations/github/index.js';
import type { DeploymentService } from '../services/deployment.service.js';
import type { DeploymentArtifactService } from '../services/deploymentArtifact.service.js';
import type { ProjectDeploymentService } from '../services/projectDeployment.service.js';
import type { ProjectGitHubRepositoryService } from '../services/projectGitHubRepository.service.js';
import { authRouter } from './auth.routes.js';
import { createGitHubRouter } from './github.routes.js';
import { healthRouter } from './health.routes.js';
import { createProjectRouter } from './project.routes.js';

export interface CreateV1RouterOptions {
  readonly gitHubInstallationService?: GitHubInstallationService;
  readonly gitHubWebhookService?: GitHubWebhookService;
  readonly gitHubRepositoryDiscoveryService?: GitHubRepositoryDiscoveryProvider;
  readonly gitHubSourceResolutionService?: GitHubSourceResolutionProvider;
  readonly projectGitHubRepositoryService?: ProjectGitHubRepositoryService;
  readonly projectDeploymentService?: ProjectDeploymentService;
  readonly deploymentService?: DeploymentService;
  readonly deploymentArtifactService?: DeploymentArtifactService;
}

export function createV1Router(options: CreateV1RouterOptions = {}): Router {
  const router = Router();
  const githubService =
    options.gitHubInstallationService ?? gitHubIntegration.installationService;
  const githubWebhookService =
    options.gitHubWebhookService ?? gitHubIntegration.webhookService;
  const githubRepositoryDiscoveryService =
    options.gitHubRepositoryDiscoveryService ?? gitHubIntegration.repositoryDiscoveryService;

  router.use('/health', healthRouter);
  router.use('/auth', authRouter);
  router.use(
    '/projects',
    createProjectRouter({
      gitHubRepositoryDiscoveryService: options.gitHubRepositoryDiscoveryService,
      gitHubSourceResolutionService: options.gitHubSourceResolutionService,
      projectGitHubRepositoryService: options.projectGitHubRepositoryService,
      projectDeploymentService: options.projectDeploymentService,
      deploymentService: options.deploymentService,
      deploymentArtifactService: options.deploymentArtifactService,
    }),
  );
  router.use(
    '/github',
    createGitHubRouter(githubService, githubWebhookService, githubRepositoryDiscoveryService),
  );

  return router;
}

export const v1Router = createV1Router();

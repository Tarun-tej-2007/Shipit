import { Router } from 'express';
import {
  type GitHubInstallationService,
  gitHubIntegration,
  type GitHubWebhookService,
} from '../integrations/github/index.js';
import { authRouter } from './auth.routes.js';
import { createGitHubRouter } from './github.routes.js';
import { healthRouter } from './health.routes.js';
import { projectRouter } from './project.routes.js';

export interface CreateV1RouterOptions {
  readonly gitHubInstallationService?: GitHubInstallationService;
  readonly gitHubWebhookService?: GitHubWebhookService;
}

export function createV1Router(options: CreateV1RouterOptions = {}): Router {
  const router = Router();
  const githubService =
    options.gitHubInstallationService ?? gitHubIntegration.installationService;
  const githubWebhookService =
    options.gitHubWebhookService ?? gitHubIntegration.webhookService;

  router.use('/health', healthRouter);
  router.use('/auth', authRouter);
  router.use('/projects', projectRouter);
  router.use('/github', createGitHubRouter(githubService, githubWebhookService));

  return router;
}

export const v1Router = createV1Router();

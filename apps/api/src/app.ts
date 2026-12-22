import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { corsOptions } from './config/cors.js';
import type {
  GitHubInstallationService,
  GitHubRepositoryDiscoveryProvider,
  GitHubSourceResolutionProvider,
  GitHubWebhookService,
} from './integrations/github/index.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { requestLoggerMiddleware } from './middleware/requestLogger.js';
import { createV1Router } from './routes/index.js';
import { createProjectRouter } from './routes/project.routes.js';
import type { DeploymentService } from './services/deployment.service.js';
import type { DeploymentArtifactService } from './services/deploymentArtifact.service.js';
import type { ProjectDeploymentService } from './services/projectDeployment.service.js';
import type { ProjectGitHubRepositoryService } from './services/projectGitHubRepository.service.js';

const GITHUB_WEBHOOK_PATH = '/api/v1/github/webhooks';

export interface CreateAppOptions {
  readonly gitHubInstallationService?: GitHubInstallationService;
  readonly gitHubWebhookService?: GitHubWebhookService;
  readonly gitHubRepositoryDiscoveryService?: GitHubRepositoryDiscoveryProvider;
  readonly gitHubSourceResolutionService?: GitHubSourceResolutionProvider;
  readonly projectGitHubRepositoryService?: ProjectGitHubRepositoryService;
  readonly projectDeploymentService?: ProjectDeploymentService;
  readonly deploymentService?: DeploymentService;
  readonly deploymentArtifactService?: DeploymentArtifactService;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const jsonBodyParser = express.json({ limit: '1mb' });

  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(requestIdMiddleware);
  app.use(requestLoggerMiddleware);
  app.use(helmet());
  app.use(cors(corsOptions));
  app.use((req, res, next) => {
    // Preserve exact raw request bytes for HMAC-SHA256 verification on GitHub webhooks
    const normalizedPath = req.path.replace(/\/+$/, '').toLowerCase();
    if (req.method === 'POST' && normalizedPath === GITHUB_WEBHOOK_PATH) {
      next();
      return;
    }
    jsonBodyParser(req, res, next);
  });
  app.use(cookieParser());

  app.use(
    '/api/v1',
    createV1Router({
      gitHubInstallationService: options.gitHubInstallationService,
      gitHubWebhookService: options.gitHubWebhookService,
      gitHubRepositoryDiscoveryService: options.gitHubRepositoryDiscoveryService,
      gitHubSourceResolutionService: options.gitHubSourceResolutionService,
      projectGitHubRepositoryService: options.projectGitHubRepositoryService,
      projectDeploymentService: options.projectDeploymentService,
      deploymentService: options.deploymentService,
      deploymentArtifactService: options.deploymentArtifactService,
    }),
  );
  app.use(
    '/api/projects',
    createProjectRouter({
      gitHubRepositoryDiscoveryService: options.gitHubRepositoryDiscoveryService,
      gitHubSourceResolutionService: options.gitHubSourceResolutionService,
      projectGitHubRepositoryService: options.projectGitHubRepositoryService,
      projectDeploymentService: options.projectDeploymentService,
      deploymentService: options.deploymentService,
      deploymentArtifactService: options.deploymentArtifactService,
    }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

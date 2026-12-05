import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { corsOptions } from './config/cors.js';
import type { GitHubInstallationService } from './integrations/github/index.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { requestLoggerMiddleware } from './middleware/requestLogger.js';
import { createV1Router } from './routes/index.js';
import { projectRouter } from './routes/project.routes.js';

export interface CreateAppOptions {
  readonly gitHubInstallationService?: GitHubInstallationService;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(requestIdMiddleware);
  app.use(requestLoggerMiddleware);
  app.use(helmet());
  app.use(cors(corsOptions));
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  app.use(
    '/api/v1',
    createV1Router({
      gitHubInstallationService: options.gitHubInstallationService,
    }),
  );
  app.use('/api/projects', projectRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

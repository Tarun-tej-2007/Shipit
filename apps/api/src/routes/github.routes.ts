import {
  githubInstallationNumericIdParamSchema,
  listInstallationRepositoriesQuerySchema,
} from '@shipit/shared';
import express, { type NextFunction, type Request, type Response, Router } from 'express';
import { createGitHubController } from '../controllers/github.controller.js';
import type {
  GitHubInstallationService,
  GitHubRepositoryDiscoveryProvider,
  GitHubWebhookService,
} from '../integrations/github/index.js';
import { requireAuth } from '../middleware/auth.js';
import { validateRequest } from '../middleware/validate.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { AppError } from '../utils/errors.js';

const WEBHOOK_RAW_BODY_LIMIT = '1mb';

function requireJsonWebhookContentType(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  const contentType = req.header('content-type');
  if (!contentType || !req.is(['application/json', 'application/*+json'])) {
    next(
      new AppError(
        'GitHub webhook requests must use application/json content type',
        415,
        'UNSUPPORTED_MEDIA_TYPE',
      ),
    );
    return;
  }
  next();
}

export function createGitHubRouter(
  installationService: GitHubInstallationService,
  webhookService?: GitHubWebhookService,
  repositoryDiscoveryService?: GitHubRepositoryDiscoveryProvider,
): Router {
  const router = Router();
  const controller = createGitHubController(
    installationService,
    webhookService,
    repositoryDiscoveryService,
  );
  const webhookRawBodyParser = express.raw({
    type: '*/*',
    limit: WEBHOOK_RAW_BODY_LIMIT,
  });

  router.get('/status', requireAuth, (req, res) => {
    controller.getStatus(req, res);
  });

  router.get('/install', requireAuth, asyncHandler(controller.initiateInstallRedirect));
  router.post('/install', requireAuth, asyncHandler(controller.initiateInstallJson));
  router.get('/callback', asyncHandler(controller.handleCallback));

  router.post(
    '/webhooks',
    requireJsonWebhookContentType,
    webhookRawBodyParser,
    asyncHandler(controller.handleWebhook),
  );

  router.get('/installations', requireAuth, asyncHandler(controller.listInstallations));
  router.get(
    '/installations/:installationId',
    requireAuth,
    validateRequest({ params: githubInstallationNumericIdParamSchema }),
    asyncHandler(controller.getInstallation),
  );
  router.get(
    '/installations/:installationId/repositories',
    requireAuth,
    validateRequest({
      params: githubInstallationNumericIdParamSchema,
      query: listInstallationRepositoriesQuerySchema,
    }),
    asyncHandler(controller.listInstallationRepositories),
  );
  router.delete(
    '/installations/:installationId',
    requireAuth,
    validateRequest({ params: githubInstallationNumericIdParamSchema }),
    asyncHandler(controller.disconnectInstallation),
  );

  return router;
}

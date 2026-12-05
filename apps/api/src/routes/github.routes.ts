import { Router } from 'express';
import { createGitHubController } from '../controllers/github.controller.js';
import type { GitHubInstallationService } from '../integrations/github/index.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../utils/asyncHandler.js';

export function createGitHubRouter(installationService: GitHubInstallationService): Router {
  const router = Router();
  const controller = createGitHubController(installationService);

  router.get('/status', requireAuth, (req, res) => {
    controller.getStatus(req, res);
  });

  router.get('/install', requireAuth, asyncHandler(controller.initiateInstallRedirect));
  router.post('/install', requireAuth, asyncHandler(controller.initiateInstallJson));
  router.get('/callback', asyncHandler(controller.handleCallback));

  return router;
}

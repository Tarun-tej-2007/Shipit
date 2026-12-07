import type { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  authorizationService,
  type AuthorizeProjectAccessOptions,
  type ProjectPermission,
} from '../services/authorization.service.js';
import { UnauthorizedError } from '../utils/errors.js';

export function requireProjectPermission(
  permission: ProjectPermission,
  options?: AuthorizeProjectAccessOptions,
): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.auth) {
      next(new UnauthorizedError('Authentication required', 'UNAUTHORIZED'));
      return;
    }

    const projectId = req.params.projectId;
    if (!projectId) {
      next(new UnauthorizedError('Missing project context', 'MISSING_PROJECT_ID'));
      return;
    }

    void authorizationService
      .authorizeProjectAccess(projectId, req.auth.userId, permission, options)
      .then((projectAuth) => {
        req.projectAuth = projectAuth;
        next();
      })
      .catch(next);
  };
}

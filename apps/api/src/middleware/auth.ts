import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../utils/errors.js';
import { verifyAccessToken } from '../utils/jwt.js';

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const authHeader = req.header('authorization');
  if (!authHeader) {
    next(new UnauthorizedError('Missing Authorization header', 'MISSING_AUTH_HEADER'));
    return;
  }

  const [scheme, token, ...extra] = authHeader.split(' ');
  if (scheme !== 'Bearer' || !token || extra.length > 0) {
    next(new UnauthorizedError('Invalid Authorization header format', 'INVALID_AUTH_HEADER'));
    return;
  }

  try {
    const claims = verifyAccessToken(token);
    req.auth = {
      userId: claims.sub,
      email: claims.email,
    };
    next();
  } catch (error) {
    next(error);
  }
}

import type { NextFunction, Request, Response } from 'express';
import { logger } from '../config/logger.js';

const SENSITIVE_QUERY_PARAM_PATTERN =
  /([?&](?:code|state|token|access_token|refresh_token|client_secret|secret)=)[^&]*/gi;

export function sanitizeLoggedUrl(originalUrl: string): string {
  return originalUrl.replace(SENSITIVE_QUERY_PARAM_PATTERN, '$1[REDACTED]');
}

export function requestLoggerMiddleware(req: Request, res: Response, next: NextFunction): void {
  const startedAt = process.hrtime.bigint();

  res.on('finish', () => {
    const durationNs = process.hrtime.bigint() - startedAt;
    const durationMs = Number(durationNs) / 1_000_000;

    const logPayload = {
      requestId: req.requestId,
      method: req.method,
      path: sanitizeLoggedUrl(req.originalUrl),
      statusCode: res.statusCode,
      durationMs: Math.round(durationMs * 100) / 100,
      userId: req.auth?.userId,
    };

    if (res.statusCode >= 500) {
      logger.error(logPayload, 'HTTP request failed');
    } else if (res.statusCode >= 400) {
      logger.warn(logPayload, 'HTTP request completed with client error');
    } else {
      logger.info(logPayload, 'HTTP request completed');
    }
  });

  next();
}

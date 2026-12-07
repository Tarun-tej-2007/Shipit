import { Prisma } from '@prisma/client';
import type { ApiErrorResponse, ValidationFieldError } from '@shipit/shared';
import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { logger } from '../config/logger.js';
import { AppError, NotFoundError } from '../utils/errors.js';

export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  next(new NotFoundError(`Route ${req.method} ${req.originalUrl} not found`, 'ROUTE_NOT_FOUND'));
}

function formatZodIssues(error: ZodError): ValidationFieldError[] {
  return error.issues.map((issue) => ({
    field: issue.path.length > 0 ? issue.path.join('.') : 'body',
    message: issue.message,
  }));
}

function isJsonSyntaxError(error: unknown): error is SyntaxError & { status?: number } {
  return error instanceof SyntaxError && 'status' in error && error.status === 400;
}

function isPayloadTooLargeError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (('type' in error && error.type === 'entity.too.large') ||
      ('status' in error && error.status === 413))
  );
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const requestId = req.requestId;

  if (err instanceof AppError) {
    const body: ApiErrorResponse = {
      error: {
        code: err.code,
        message: err.message,
        requestId,
        ...(err.details ? { details: err.details } : {}),
      },
    };
    res.status(err.statusCode).json(body);
    return;
  }

  if (err instanceof ZodError) {
    const body: ApiErrorResponse = {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        requestId,
        details: formatZodIssues(err),
      },
    };
    res.status(400).json(body);
    return;
  }

  if (isPayloadTooLargeError(err)) {
    const body: ApiErrorResponse = {
      error: {
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Request payload exceeds maximum allowed size',
        requestId,
      },
    };
    res.status(413).json(body);
    return;
  }

  if (isJsonSyntaxError(err)) {
    const body: ApiErrorResponse = {
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON request body',
        requestId,
      },
    };
    res.status(400).json(body);
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      const body: ApiErrorResponse = {
        error: {
          code: 'CONFLICT',
          message: 'A record with the provided unique value already exists',
          requestId,
        },
      };
      res.status(409).json(body);
      return;
    }

    if (err.code === 'P2025') {
      const body: ApiErrorResponse = {
        error: {
          code: 'NOT_FOUND',
          message: 'Requested record was not found',
          requestId,
        },
      };
      res.status(404).json(body);
      return;
    }
  }

  logger.error(
    {
      requestId,
      method: req.method,
      path: req.originalUrl,
      err: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : err,
    },
    'Unhandled server error',
  );

  const body: ApiErrorResponse = {
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected internal error occurred',
      requestId,
    },
  };
  res.status(500).json(body);
}

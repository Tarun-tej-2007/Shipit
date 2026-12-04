import type { ApiSuccessResponse, HealthCheckResponse } from '@shipit/shared';
import type { Request, Response } from 'express';
import { healthService } from '../services/health.service.js';

export const healthController = {
  check: async (req: Request, res: Response): Promise<void> => {
    const health = await healthService.getHealth();
    const statusCode = health.status === 'ok' ? 200 : 503;

    const payload: ApiSuccessResponse<HealthCheckResponse> = {
      data: health,
      requestId: req.requestId,
    };

    res.status(statusCode).json(payload);
  },
};

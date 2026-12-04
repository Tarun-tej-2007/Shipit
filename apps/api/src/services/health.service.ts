import type { HealthCheckResponse } from '@shipit/shared';
import { env } from '../config/env.js';
import { checkDatabaseHealth } from '../repositories/prisma.js';

export const healthService = {
  async getHealth(): Promise<HealthCheckResponse> {
    const dbUp = await checkDatabaseHealth();

    return {
      status: dbUp ? 'ok' : 'degraded',
      service: 'shipit-api',
      environment: env.NODE_ENV,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      checks: {
        database: dbUp ? 'up' : 'down',
      },
    };
  },
};

import type { ApiSuccessResponse, HealthCheckResponse } from '@shipit/shared';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

describe('GET /api/v1/health', () => {
  const app = createApp();

  it('returns 200 OK with service and database status', async () => {
    const response = await request(app).get('/api/v1/health');

    expect(response.status).toBe(200);
    expect(response.headers['x-request-id']).toBeDefined();

    const body = response.body as ApiSuccessResponse<HealthCheckResponse>;
    expect(body.requestId).toBe(response.headers['x-request-id']);
    expect(body.data.status).toBe('ok');
    expect(body.data.service).toBe('shipit-api');
    expect(body.data.environment).toBe('test');
    expect(body.data.checks.database).toBe('up');
    expect(typeof body.data.uptimeSeconds).toBe('number');
    expect(typeof body.data.timestamp).toBe('string');
  });

  it('propagates a valid incoming X-Request-Id header', async () => {
    const customRequestId = 'req-health-check-123';
    const response = await request(app)
      .get('/api/v1/health')
      .set('X-Request-Id', customRequestId);

    expect(response.status).toBe(200);
    expect(response.headers['x-request-id']).toBe(customRequestId);

    const body = response.body as ApiSuccessResponse<HealthCheckResponse>;
    expect(body.requestId).toBe(customRequestId);
  });

  it('returns 404 structured error for unknown routes', async () => {
    const response = await request(app).get('/api/v1/does-not-exist');

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      error: {
        code: 'ROUTE_NOT_FOUND',
      },
    });
  });
});

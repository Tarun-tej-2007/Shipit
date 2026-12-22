import type { CorsOptions } from 'cors';
import { env } from './env.js';
import { ForbiddenError } from '../utils/errors.js';

export const corsOptions: CorsOptions = {
  origin(origin, callback) {
    // Allow non-browser requests with no Origin header (curl, server-to-server, health probes)
    if (!origin) {
      callback(null, true);
      return;
    }

    if (env.corsOrigins.includes(origin)) {
      callback(null, true);
      return;
    }

    callback(new ForbiddenError(`Origin '${origin}' is not allowed by CORS policy`, 'CORS_ORIGIN_DENIED'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
  exposedHeaders: ['X-Request-Id', 'Content-Disposition'],
  maxAge: 600,
};

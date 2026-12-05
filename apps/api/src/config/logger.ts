import pino from 'pino';
import { env } from './env.js';

export const logger = pino({
  level: env.resolvedLogLevel,
  base: {
    service: 'shipit-api',
    environment: env.NODE_ENV,
  },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      '*.password',
      '*.passwordHash',
      '*.refreshToken',
      '*.accessToken',
      '*.access_token',
      '*.privateKey',
      '*.clientSecret',
      '*.client_secret',
      '*.webhookSecret',
      '*.githubToken',
      '*.installationToken',
      '*.appJwt',
      '*.oauthCode',
      '*.code',
      'github.privateKey',
      'github.clientSecret',
      'github.webhookSecret',
    ],
    censor: '[REDACTED]',
  },
  timestamp: pino.stdTimeFunctions.isoTime,
});

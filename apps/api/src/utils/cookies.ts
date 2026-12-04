import type { CookieOptions, Response } from 'express';
import { env } from '../config/env.js';

export const REFRESH_TOKEN_COOKIE_NAME = 'shipit_refresh_token';
const REFRESH_COOKIE_PATH = '/api/v1/auth';

function buildRefreshCookieOptions(maxAgeMs?: number): CookieOptions {
  const options: CookieOptions = {
    httpOnly: true,
    secure: env.isProduction,
    sameSite: 'lax',
    path: REFRESH_COOKIE_PATH,
  };

  if (env.COOKIE_DOMAIN) {
    options.domain = env.COOKIE_DOMAIN;
  }

  if (typeof maxAgeMs === 'number') {
    options.maxAge = maxAgeMs;
  }

  return options;
}

export function setRefreshTokenCookie(res: Response, rawToken: string): void {
  const maxAgeMs = env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;
  res.cookie(REFRESH_TOKEN_COOKIE_NAME, rawToken, buildRefreshCookieOptions(maxAgeMs));
}

export function clearRefreshTokenCookie(res: Response): void {
  res.clearCookie(REFRESH_TOKEN_COOKIE_NAME, buildRefreshCookieOptions());
}

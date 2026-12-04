import jwt, { type SignOptions } from 'jsonwebtoken';
import { env } from '../config/env.js';
import { UnauthorizedError } from './errors.js';

export interface AccessTokenClaims {
  sub: string;
  email: string;
  type: 'access';
}

export function signAccessToken(userId: string, email: string): string {
  const payload: AccessTokenClaims = {
    sub: userId,
    email,
    type: 'access',
  };

  const options: SignOptions = {
    expiresIn: env.JWT_ACCESS_EXPIRES_IN as SignOptions['expiresIn'],
    issuer: 'shipit-api',
    audience: 'shipit-client',
  };

  return jwt.sign(payload, env.JWT_ACCESS_SECRET, options);
}

export function verifyAccessToken(token: string): AccessTokenClaims {
  try {
    const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, {
      issuer: 'shipit-api',
      audience: 'shipit-client',
    });

    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      typeof decoded.sub !== 'string' ||
      typeof decoded.email !== 'string' ||
      decoded.type !== 'access'
    ) {
      throw new UnauthorizedError('Invalid access token payload', 'INVALID_ACCESS_TOKEN');
    }

    return {
      sub: decoded.sub,
      email: decoded.email,
      type: 'access',
    };
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      throw error;
    }
    throw new UnauthorizedError('Invalid or expired access token', 'INVALID_ACCESS_TOKEN');
  }
}

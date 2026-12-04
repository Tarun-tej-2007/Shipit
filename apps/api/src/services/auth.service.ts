import crypto from 'node:crypto';
import type { User } from '@prisma/client';
import type {
  AuthResponse,
  LoginInput,
  RefreshResponse,
  RegisterInput,
  UserDTO,
} from '@shipit/shared';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { refreshTokenRepository } from '../repositories/refreshToken.repository.js';
import { userRepository } from '../repositories/user.repository.js';
import { generateOpaqueToken, hashPassword, hashToken, verifyPassword } from '../utils/crypto.js';
import { ConflictError, UnauthorizedError } from '../utils/errors.js';
import { signAccessToken } from '../utils/jwt.js';

export interface SessionMetadata {
  userAgent?: string;
  ipAddress?: string;
}

export interface AuthSessionResult {
  response: AuthResponse;
  rawRefreshToken: string;
}

export interface RefreshSessionResult {
  response: RefreshResponse;
  rawRefreshToken: string;
}

function toUserDTO(user: User): UserDTO {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    isActive: user.isActive,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

function getRefreshTokenExpiry(): Date {
  const ttlMs = env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;
  return new Date(Date.now() + ttlMs);
}

export const authService = {
  async register(input: RegisterInput, metadata: SessionMetadata): Promise<AuthSessionResult> {
    const existing = await userRepository.findByEmail(input.email);
    if (existing) {
      throw new ConflictError('An account with this email already exists', 'EMAIL_ALREADY_EXISTS');
    }

    const passwordHash = await hashPassword(input.password);
    const user = await userRepository.create({
      email: input.email,
      name: input.name,
      passwordHash,
    });

    const rawRefreshToken = generateOpaqueToken();
    const tokenHash = hashToken(rawRefreshToken);
    const familyId = crypto.randomUUID();

    await refreshTokenRepository.create({
      tokenHash,
      familyId,
      userId: user.id,
      expiresAt: getRefreshTokenExpiry(),
      userAgent: metadata.userAgent,
      ipAddress: metadata.ipAddress,
    });

    const accessToken = signAccessToken(user.id, user.email);

    return {
      response: {
        user: toUserDTO(user),
        accessToken,
        expiresIn: env.JWT_ACCESS_EXPIRES_IN,
      },
      rawRefreshToken,
    };
  },

  async login(input: LoginInput, metadata: SessionMetadata): Promise<AuthSessionResult> {
    const user = await userRepository.findByEmail(input.email);
    if (!user) {
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const passwordMatches = await verifyPassword(input.password, user.passwordHash);
    if (!passwordMatches) {
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    if (!user.isActive) {
      throw new UnauthorizedError('Account is disabled', 'ACCOUNT_INACTIVE');
    }

    const rawRefreshToken = generateOpaqueToken();
    const tokenHash = hashToken(rawRefreshToken);
    const familyId = crypto.randomUUID();

    await refreshTokenRepository.create({
      tokenHash,
      familyId,
      userId: user.id,
      expiresAt: getRefreshTokenExpiry(),
      userAgent: metadata.userAgent,
      ipAddress: metadata.ipAddress,
    });

    const accessToken = signAccessToken(user.id, user.email);

    return {
      response: {
        user: toUserDTO(user),
        accessToken,
        expiresIn: env.JWT_ACCESS_EXPIRES_IN,
      },
      rawRefreshToken,
    };
  },

  async refresh(
    rawRefreshToken: string,
    metadata: SessionMetadata,
  ): Promise<RefreshSessionResult> {
    const tokenHash = hashToken(rawRefreshToken);
    const existing = await refreshTokenRepository.findByTokenHashWithUser(tokenHash);

    if (!existing) {
      throw new UnauthorizedError('Invalid refresh token', 'INVALID_REFRESH_TOKEN');
    }

    if (existing.revokedAt !== null) {
      // Reuse detection: revoke all tokens belonging to this token family
      await refreshTokenRepository.revokeFamily(existing.familyId);
      logger.warn(
        { userId: existing.userId, familyId: existing.familyId },
        'Refresh token reuse detected; revoked entire token family',
      );
      throw new UnauthorizedError('Refresh token has been revoked', 'REFRESH_TOKEN_REVOKED');
    }

    if (existing.expiresAt.getTime() <= Date.now()) {
      await refreshTokenRepository.revokeByTokenHash(tokenHash);
      throw new UnauthorizedError('Refresh token has expired', 'REFRESH_TOKEN_EXPIRED');
    }

    if (!existing.user.isActive) {
      await refreshTokenRepository.revokeFamily(existing.familyId);
      throw new UnauthorizedError('Account is disabled', 'ACCOUNT_INACTIVE');
    }

    const nextRawToken = generateOpaqueToken();
    const nextTokenHash = hashToken(nextRawToken);

    await refreshTokenRepository.rotate(existing.id, {
      tokenHash: nextTokenHash,
      familyId: existing.familyId,
      userId: existing.userId,
      expiresAt: getRefreshTokenExpiry(),
      userAgent: metadata.userAgent,
      ipAddress: metadata.ipAddress,
    });

    const accessToken = signAccessToken(existing.user.id, existing.user.email);

    return {
      response: {
        accessToken,
        expiresIn: env.JWT_ACCESS_EXPIRES_IN,
      },
      rawRefreshToken: nextRawToken,
    };
  },

  async logout(rawRefreshToken: string | undefined): Promise<void> {
    if (!rawRefreshToken) {
      return;
    }
    const tokenHash = hashToken(rawRefreshToken);
    await refreshTokenRepository.revokeByTokenHash(tokenHash);
  },

  async logoutAll(userId: string): Promise<void> {
    await refreshTokenRepository.revokeAllForUser(userId);
  },

  async getCurrentUser(userId: string): Promise<UserDTO> {
    const user = await userRepository.findById(userId);
    if (!user || !user.isActive) {
      throw new UnauthorizedError('User session is no longer valid', 'INVALID_SESSION');
    }
    return toUserDTO(user);
  },
};

import type { RefreshToken, User } from '@prisma/client';
import { prisma } from './prisma.js';

export interface CreateRefreshTokenParams {
  tokenHash: string;
  familyId: string;
  userId: string;
  expiresAt: Date;
  userAgent?: string;
  ipAddress?: string;
}

export type RefreshTokenWithUser = RefreshToken & { user: User };

export const refreshTokenRepository = {
  async create(data: CreateRefreshTokenParams): Promise<RefreshToken> {
    return prisma.refreshToken.create({
      data: {
        tokenHash: data.tokenHash,
        familyId: data.familyId,
        userId: data.userId,
        expiresAt: data.expiresAt,
        userAgent: data.userAgent ?? null,
        ipAddress: data.ipAddress ?? null,
      },
    });
  },

  async findByTokenHashWithUser(tokenHash: string): Promise<RefreshTokenWithUser | null> {
    return prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
  },

  async revokeByTokenHash(tokenHash: string): Promise<number> {
    const result = await prisma.refreshToken.updateMany({
      where: {
        tokenHash,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    });
    return result.count;
  },

  async revokeFamily(familyId: string): Promise<number> {
    const result = await prisma.refreshToken.updateMany({
      where: {
        familyId,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    });
    return result.count;
  },

  async revokeAllForUser(userId: string): Promise<number> {
    const result = await prisma.refreshToken.updateMany({
      where: {
        userId,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    });
    return result.count;
  },

  async rotate(
    currentTokenId: string,
    nextToken: CreateRefreshTokenParams,
  ): Promise<RefreshToken> {
    return prisma.$transaction(async (tx) => {
      const created = await tx.refreshToken.create({
        data: {
          tokenHash: nextToken.tokenHash,
          familyId: nextToken.familyId,
          userId: nextToken.userId,
          expiresAt: nextToken.expiresAt,
          userAgent: nextToken.userAgent ?? null,
          ipAddress: nextToken.ipAddress ?? null,
        },
      });

      const updated = await tx.refreshToken.updateMany({
        where: {
          id: currentTokenId,
          revokedAt: null,
        },
        data: {
          revokedAt: new Date(),
          replacedByTokenId: created.id,
        },
      });

      if (updated.count === 0) {
        throw new Error('Refresh token was already revoked during rotation');
      }

      return created;
    });
  },
};

import type {
  ApiSuccessResponse,
  AuthResponse,
  LoginInput,
  MessageResponse,
  RefreshResponse,
  RegisterInput,
  UserDTO,
} from '@shipit/shared';
import type { Request, Response } from 'express';
import { authService, type SessionMetadata } from '../services/auth.service.js';
import {
  clearRefreshTokenCookie,
  REFRESH_TOKEN_COOKIE_NAME,
  setRefreshTokenCookie,
} from '../utils/cookies.js';
import { UnauthorizedError } from '../utils/errors.js';

function getSessionMetadata(req: Request): SessionMetadata {
  return {
    userAgent: req.header('user-agent'),
    ipAddress: req.ip,
  };
}

function getRefreshTokenFromCookie(req: Request): string | undefined {
  const cookies: unknown = req.cookies;
  if (typeof cookies !== 'object' || cookies === null) {
    return undefined;
  }
  const value = (cookies as Record<string, unknown>)[REFRESH_TOKEN_COOKIE_NAME];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export const authController = {
  register: async (req: Request, res: Response): Promise<void> => {
    const input = req.body as RegisterInput;
    const { response, rawRefreshToken } = await authService.register(
      input,
      getSessionMetadata(req),
    );

    setRefreshTokenCookie(res, rawRefreshToken);

    const payload: ApiSuccessResponse<AuthResponse> = {
      data: response,
      requestId: req.requestId,
    };
    res.status(201).json(payload);
  },

  login: async (req: Request, res: Response): Promise<void> => {
    const input = req.body as LoginInput;
    const { response, rawRefreshToken } = await authService.login(
      input,
      getSessionMetadata(req),
    );

    setRefreshTokenCookie(res, rawRefreshToken);

    const payload: ApiSuccessResponse<AuthResponse> = {
      data: response,
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },

  refresh: async (req: Request, res: Response): Promise<void> => {
    const rawRefreshToken = getRefreshTokenFromCookie(req);
    if (!rawRefreshToken) {
      clearRefreshTokenCookie(res);
      throw new UnauthorizedError('Missing refresh token cookie', 'MISSING_REFRESH_TOKEN');
    }

    try {
      const { response, rawRefreshToken: nextRawToken } = await authService.refresh(
        rawRefreshToken,
        getSessionMetadata(req),
      );

      setRefreshTokenCookie(res, nextRawToken);

      const payload: ApiSuccessResponse<RefreshResponse> = {
        data: response,
        requestId: req.requestId,
      };
      res.status(200).json(payload);
    } catch (error) {
      clearRefreshTokenCookie(res);
      throw error;
    }
  },

  logout: async (req: Request, res: Response): Promise<void> => {
    const rawRefreshToken = getRefreshTokenFromCookie(req);
    await authService.logout(rawRefreshToken);
    clearRefreshTokenCookie(res);

    const payload: ApiSuccessResponse<MessageResponse> = {
      data: { message: 'Logged out successfully' },
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },

  logoutAll: async (req: Request, res: Response): Promise<void> => {
    if (!req.auth) {
      throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
    }

    await authService.logoutAll(req.auth.userId);
    clearRefreshTokenCookie(res);

    const payload: ApiSuccessResponse<MessageResponse> = {
      data: { message: 'All sessions revoked successfully' },
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },

  me: async (req: Request, res: Response): Promise<void> => {
    if (!req.auth) {
      throw new UnauthorizedError('Authentication required', 'UNAUTHORIZED');
    }

    const user = await authService.getCurrentUser(req.auth.userId);
    const payload: ApiSuccessResponse<UserDTO> = {
      data: user,
      requestId: req.requestId,
    };
    res.status(200).json(payload);
  },
};

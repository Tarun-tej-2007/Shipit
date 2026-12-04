import crypto from 'node:crypto';
import type {
  ApiErrorResponse,
  ApiSuccessResponse,
  AuthResponse,
  MessageResponse,
  RefreshResponse,
  UserDTO,
} from '@shipit/shared';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/repositories/prisma.js';
import { REFRESH_TOKEN_COOKIE_NAME } from '../src/utils/cookies.js';

function createTestEmail(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}@test.shipit.local`;
}

function extractCookieHeader(setCookieHeader: string[] | string | undefined): string {
  const cookies = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];

  const target = cookies.find((cookie) => cookie.startsWith(`${REFRESH_TOKEN_COOKIE_NAME}=`));
  if (!target) {
    throw new Error(`Expected ${REFRESH_TOKEN_COOKIE_NAME} cookie in Set-Cookie header`);
  }

  const cookiePair = target.split(';')[0];
  if (!cookiePair) {
    throw new Error('Malformed Set-Cookie header');
  }
  return cookiePair;
}

function extractRawTokenValue(cookiePair: string): string {
  const [, value = ''] = cookiePair.split('=');
  return decodeURIComponent(value);
}

describe('Authentication API (/api/v1/auth)', () => {
  const app = createApp();
  const createdUserIds: string[] = [];

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
  });

  describe('POST /api/v1/auth/register', () => {
    it('registers a user, hashes password, sets HttpOnly refresh cookie, and returns access token', async () => {
      const email = createTestEmail('register');
      const password = 'StrongPassword123';

      const response = await request(app).post('/api/v1/auth/register').send({
        name: 'Ada Lovelace',
        email,
        password,
      });

      expect(response.status).toBe(201);

      const body = response.body as ApiSuccessResponse<AuthResponse>;
      createdUserIds.push(body.data.user.id);

      expect(body.data.user.email).toBe(email.toLowerCase());
      expect(body.data.user.name).toBe('Ada Lovelace');
      expect(body.data.user).not.toHaveProperty('passwordHash');
      expect(body.data.accessToken).toBeTruthy();

      const setCookie = response.headers['set-cookie'];
      const cookiePair = extractCookieHeader(setCookie);
      const rawToken = extractRawTokenValue(cookiePair);
      expect(rawToken.length).toBeGreaterThan(20);

      // Verify HttpOnly flag is set on the cookie
      const cookieList = Array.isArray(setCookie) ? setCookie : [String(setCookie)];
      expect(cookieList[0]).toContain('HttpOnly');

      // Verify DB stores hashed password & hashed refresh token (never plaintext)
      const dbUser = await prisma.user.findUnique({
        where: { id: body.data.user.id },
        include: { refreshTokens: true },
      });

      expect(dbUser).not.toBeNull();
      expect(dbUser?.passwordHash).not.toBe(password);
      expect(dbUser?.passwordHash.startsWith('$2')).toBe(true);
      expect(dbUser?.refreshTokens).toHaveLength(1);
      expect(dbUser?.refreshTokens[0]?.tokenHash).not.toBe(rawToken);
      expect(dbUser?.refreshTokens[0]?.tokenHash).toHaveLength(64);
    });

    it('rejects duplicate email registration with 409 Conflict', async () => {
      const email = createTestEmail('dup');
      const payload = {
        name: 'Grace Hopper',
        email,
        password: 'StrongPassword123',
      };

      const first = await request(app).post('/api/v1/auth/register').send(payload);
      expect(first.status).toBe(201);
      const firstBody = first.body as ApiSuccessResponse<AuthResponse>;
      createdUserIds.push(firstBody.data.user.id);

      const second = await request(app).post('/api/v1/auth/register').send(payload);
      expect(second.status).toBe(409);

      const errBody = second.body as ApiErrorResponse;
      expect(errBody.error.code).toBe('EMAIL_ALREADY_EXISTS');
    });

    it('rejects invalid registration input with 400 validation details', async () => {
      const response = await request(app).post('/api/v1/auth/register').send({
        name: 'A',
        email: 'not-an-email',
        password: 'weak',
      });

      expect(response.status).toBe(400);
      const errBody = response.body as ApiErrorResponse;
      expect(errBody.error.code).toBe('VALIDATION_ERROR');
      expect(errBody.error.details?.length).toBeGreaterThan(0);
    });
  });

  describe('POST /api/v1/auth/login', () => {
    it('logs in with valid credentials and returns access token + refresh cookie', async () => {
      const email = createTestEmail('login');
      const password = 'ValidPassword99';

      const regRes = await request(app).post('/api/v1/auth/register').send({
        name: 'Linus Torvalds',
        email,
        password,
      });
      expect(regRes.status).toBe(201);
      createdUserIds.push((regRes.body as ApiSuccessResponse<AuthResponse>).data.user.id);

      const loginRes = await request(app).post('/api/v1/auth/login').send({
        email,
        password,
      });

      expect(loginRes.status).toBe(200);
      const loginBody = loginRes.body as ApiSuccessResponse<AuthResponse>;
      expect(loginBody.data.user.email).toBe(email.toLowerCase());
      expect(loginBody.data.accessToken).toBeTruthy();

      const cookiePair = extractCookieHeader(loginRes.headers['set-cookie']);
      expect(extractRawTokenValue(cookiePair)).toBeTruthy();
    });

    it('rejects wrong password with 401 INVALID_CREDENTIALS', async () => {
      const email = createTestEmail('wrong-pw');

      const regRes = await request(app).post('/api/v1/auth/register').send({
        name: 'Margaret Hamilton',
        email,
        password: 'CorrectPassword1',
      });
      expect(regRes.status).toBe(201);
      createdUserIds.push((regRes.body as ApiSuccessResponse<AuthResponse>).data.user.id);

      const loginRes = await request(app).post('/api/v1/auth/login').send({
        email,
        password: 'WrongPassword1',
      });

      expect(loginRes.status).toBe(401);
      const errBody = loginRes.body as ApiErrorResponse;
      expect(errBody.error.code).toBe('INVALID_CREDENTIALS');
    });

    it('rejects non-existent email with 401 INVALID_CREDENTIALS', async () => {
      const loginRes = await request(app).post('/api/v1/auth/login').send({
        email: createTestEmail('missing'),
        password: 'SomePassword123',
      });

      expect(loginRes.status).toBe(401);
      const errBody = loginRes.body as ApiErrorResponse;
      expect(errBody.error.code).toBe('INVALID_CREDENTIALS');
    });
  });

  describe('Protected routes (GET /api/v1/auth/me)', () => {
    it('returns 401 when Authorization header is missing', async () => {
      const response = await request(app).get('/api/v1/auth/me');

      expect(response.status).toBe(401);
      const errBody = response.body as ApiErrorResponse;
      expect(errBody.error.code).toBe('MISSING_AUTH_HEADER');
    });

    it('returns 401 when access token is malformed or invalid', async () => {
      const response = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', 'Bearer invalid.jwt.token');

      expect(response.status).toBe(401);
      const errBody = response.body as ApiErrorResponse;
      expect(errBody.error.code).toBe('INVALID_ACCESS_TOKEN');
    });

    it('returns 200 with authenticated user profile when access token is valid', async () => {
      const email = createTestEmail('me');
      const regRes = await request(app).post('/api/v1/auth/register').send({
        name: 'Ken Thompson',
        email,
        password: 'SecurePassword1',
      });
      expect(regRes.status).toBe(201);
      const regBody = regRes.body as ApiSuccessResponse<AuthResponse>;
      createdUserIds.push(regBody.data.user.id);

      const meRes = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${regBody.data.accessToken}`);

      expect(meRes.status).toBe(200);
      const meBody = meRes.body as ApiSuccessResponse<UserDTO>;
      expect(meBody.data.id).toBe(regBody.data.user.id);
      expect(meBody.data.email).toBe(email.toLowerCase());
      expect(meBody.data).not.toHaveProperty('passwordHash');
    });
  });

  describe('Refresh token rotation & logout', () => {
    it('rotates refresh token on POST /api/v1/auth/refresh and detects token reuse', async () => {
      const email = createTestEmail('refresh');
      const regRes = await request(app).post('/api/v1/auth/register').send({
        name: 'Dennis Ritchie',
        email,
        password: 'SecurePassword1',
      });
      expect(regRes.status).toBe(201);
      createdUserIds.push((regRes.body as ApiSuccessResponse<AuthResponse>).data.user.id);

      const initialCookie = extractCookieHeader(regRes.headers['set-cookie']);

      // First refresh succeeds and issues a rotated cookie
      const refreshRes = await request(app)
        .post('/api/v1/auth/refresh')
        .set('Cookie', initialCookie);

      expect(refreshRes.status).toBe(200);
      const refreshBody = refreshRes.body as ApiSuccessResponse<RefreshResponse>;
      expect(refreshBody.data.accessToken).toBeTruthy();

      const rotatedCookie = extractCookieHeader(refreshRes.headers['set-cookie']);
      expect(rotatedCookie).not.toBe(initialCookie);

      // Reusing the old (already rotated) refresh token fails and revokes the token family
      const reuseRes = await request(app)
        .post('/api/v1/auth/refresh')
        .set('Cookie', initialCookie);

      expect(reuseRes.status).toBe(401);
      expect((reuseRes.body as ApiErrorResponse).error.code).toBe('REFRESH_TOKEN_REVOKED');

      // Because reuse revoked the entire token family, the rotated cookie is now invalid too
      const afterReuseRes = await request(app)
        .post('/api/v1/auth/refresh')
        .set('Cookie', rotatedCookie);

      expect(afterReuseRes.status).toBe(401);
      expect((afterReuseRes.body as ApiErrorResponse).error.code).toBe('REFRESH_TOKEN_REVOKED');
    });

    it('revokes refresh token on POST /api/v1/auth/logout and rejects subsequent refresh', async () => {
      const email = createTestEmail('logout');
      const regRes = await request(app).post('/api/v1/auth/register').send({
        name: 'Barbara Liskov',
        email,
        password: 'SecurePassword1',
      });
      expect(regRes.status).toBe(201);
      createdUserIds.push((regRes.body as ApiSuccessResponse<AuthResponse>).data.user.id);

      const cookie = extractCookieHeader(regRes.headers['set-cookie']);

      const logoutRes = await request(app)
        .post('/api/v1/auth/logout')
        .set('Cookie', cookie);

      expect(logoutRes.status).toBe(200);
      expect((logoutRes.body as ApiSuccessResponse<MessageResponse>).data.message).toBe(
        'Logged out successfully',
      );

      const refreshAfterLogout = await request(app)
        .post('/api/v1/auth/refresh')
        .set('Cookie', cookie);

      expect(refreshAfterLogout.status).toBe(401);
      expect((refreshAfterLogout.body as ApiErrorResponse).error.code).toBe(
        'REFRESH_TOKEN_REVOKED',
      );
    });

    it('returns 401 when refresh cookie is missing', async () => {
      const response = await request(app).post('/api/v1/auth/refresh');

      expect(response.status).toBe(401);
      expect((response.body as ApiErrorResponse).error.code).toBe('MISSING_REFRESH_TOKEN');
    });
  });
});

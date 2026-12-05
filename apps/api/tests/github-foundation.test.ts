import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../src/config/env.js';
import {
  createGitHubIntegration,
  FetchGitHubApiClient,
  GitHubApiError,
  type GitHubApiClient,
  GitHubAppAuthService,
  GitHubNotConfiguredError,
  normalizePrivateKey,
  parseGitHubEnv,
  redactGitHubSecrets,
} from '../src/integrations/github/index.js';

function generateTestRsaKeyPair(type: 'pkcs1' | 'pkcs8' = 'pkcs1') {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: type, format: 'pem' },
  });
}

function buildBaseAppEnv(): Record<string, string> {
  return {
    NODE_ENV: 'development',
    API_PORT: '4000',
    CORS_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgresql://shipit:shipit_dev_password_change_me@127.0.0.1:5434/shipit_dev',
    JWT_ACCESS_SECRET: 'local_dev_jwt_secret_at_least_32_characters_long',
  };
}

function buildValidGitHubEnv(privateKey: string): Record<string, string> {
  return {
    GITHUB_APP_ID: '987654',
    GITHUB_APP_CLIENT_ID: 'Iv1.testclientid123',
    GITHUB_APP_CLIENT_SECRET: 'test-client-secret-value',
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_APP_NAME: 'shipit-local-app',
    GITHUB_APP_WEBHOOK_SECRET: 'test-webhook-secret-value',
    GITHUB_APP_CALLBACK_URL: 'http://localhost:4000/api/v1/github/callback',
  };
}

describe('GitHub App Foundation (Phase 2.2.1)', () => {
  describe('Optional & Unconfigured Local Development Behavior', () => {
    it('allows startup when all GITHUB_APP_* variables are omitted', () => {
      const appEnv = parseEnv(buildBaseAppEnv());

      expect(appEnv.github.enabled).toBe(false);
      expect(appEnv.github.config).toBeNull();

      const integration = createGitHubIntegration(appEnv.github);
      expect(integration.isConfigured).toBe(false);
      expect(integration.authProvider.isConfigured()).toBe(false);
      expect(integration.installationService.getStatus()).toEqual({
        configured: false,
        appName: null,
      });

      expect(() => integration.installationService.ensureConfigured()).toThrow(
        GitHubNotConfiguredError,
      );
      expect(() => integration.authProvider.createAppJwt()).toThrow(GitHubNotConfiguredError);
    });

    it('treats whitespace-only GITHUB_APP_* variables as unconfigured', () => {
      const githubEnv = parseGitHubEnv({
        GITHUB_APP_ID: '   ',
        GITHUB_APP_NAME: '',
      });

      expect(githubEnv.enabled).toBe(false);
      expect(githubEnv.config).toBeNull();
    });

    it('fails fast with actionable errors when configuration is partially supplied', () => {
      expect(() =>
        parseGitHubEnv({
          GITHUB_APP_ID: '12345',
          GITHUB_APP_NAME: 'shipit-dev',
        }),
      ).toThrow(/Invalid GitHub App configuration/);
    });
  });

  describe('GitHub App Configuration Validation & Private Key Normalization', () => {
    it('accepts valid multiline PKCS#1 private key configuration', () => {
      const { privateKey } = generateTestRsaKeyPair('pkcs1');
      const result = parseGitHubEnv(buildValidGitHubEnv(privateKey));

      expect(result.enabled).toBe(true);
      expect(result.config?.appId).toBe(987654);
      expect(result.config?.appName).toBe('shipit-local-app');
      expect(result.config?.callbackUrl).toBe('http://localhost:4000/api/v1/github/callback');
    });

    it('normalizes escaped-newline single-line and quoted private keys (PKCS#1 and PKCS#8)', () => {
      const { privateKey: pkcs8Key } = generateTestRsaKeyPair('pkcs8');
      const escapedQuoted = `"${pkcs8Key.replace(/\n/g, '\\n')}"`;

      const normalized = normalizePrivateKey(escapedQuoted);
      expect(normalized.includes('\n')).toBe(true);
      expect(normalized.startsWith('-----BEGIN PRIVATE KEY-----')).toBe(true);

      const result = parseGitHubEnv(buildValidGitHubEnv(escapedQuoted));
      expect(result.enabled).toBe(true);
      expect(result.config?.privateKey).toBe(normalized);
    });

    it('rejects invalid GITHUB_APP_ID values', () => {
      const { privateKey } = generateTestRsaKeyPair();

      for (const badId of ['abc', '0', '-42', '12.34']) {
        expect(() =>
          parseGitHubEnv({
            ...buildValidGitHubEnv(privateKey),
            GITHUB_APP_ID: badId,
          }),
        ).toThrow(/GITHUB_APP_ID/);
      }
    });

    it('rejects malformed callback URLs, app names, secrets, and invalid private keys', () => {
      const { privateKey } = generateTestRsaKeyPair();
      const base = buildValidGitHubEnv(privateKey);

      expect(() =>
        parseGitHubEnv({ ...base, GITHUB_APP_CALLBACK_URL: 'ftp://invalid.example.com' }),
      ).toThrow(/GITHUB_APP_CALLBACK_URL/);

      expect(() =>
        parseGitHubEnv({ ...base, GITHUB_APP_NAME: 'invalid app name!' }),
      ).toThrow(/GITHUB_APP_NAME/);

      expect(() =>
        parseGitHubEnv({ ...base, GITHUB_APP_CLIENT_SECRET: 'short' }),
      ).toThrow(/GITHUB_APP_CLIENT_SECRET/);

      expect(() =>
        parseGitHubEnv({ ...base, GITHUB_APP_WEBHOOK_SECRET: 'short' }),
      ).toThrow(/GITHUB_APP_WEBHOOK_SECRET/);

      const corruptKey = '-----BEGIN RSA PRIVATE KEY-----\nnot-a-valid-key\n-----END RSA PRIVATE KEY-----';
      expect(() =>
        parseGitHubEnv({ ...base, GITHUB_APP_PRIVATE_KEY: corruptKey }),
      ).toThrow(/GITHUB_APP_PRIVATE_KEY/);

      // Reject non-RSA (EC) private keys
      const { privateKey: ecKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      });
      expect(() =>
        parseGitHubEnv({ ...base, GITHUB_APP_PRIVATE_KEY: ecKey }),
      ).toThrow(/GITHUB_APP_PRIVATE_KEY/);
    });
  });

  describe('Secret Redaction & Error Safety', () => {
    it('never leaks private keys or secrets in validation errors or JSON serialization', () => {
      const { privateKey } = generateTestRsaKeyPair();
      const fakeSecret = 'super-secret-value-not-to-leak';

      let thrownMessage = '';
      try {
        parseGitHubEnv({
          ...buildValidGitHubEnv(privateKey),
          GITHUB_APP_ID: 'invalid-id',
          GITHUB_APP_CLIENT_SECRET: fakeSecret,
        });
      } catch (error) {
        thrownMessage = error instanceof Error ? error.message : String(error);
      }

      expect(thrownMessage).not.toContain(privateKey);
      expect(thrownMessage).not.toContain(fakeSecret);

      const parsed = parseGitHubEnv(buildValidGitHubEnv(privateKey));
      const authService = new GitHubAppAuthService(parsed.config);
      const serialized = JSON.stringify(authService);
      expect(serialized).not.toContain('BEGIN RSA PRIVATE KEY');
      expect(serialized).not.toContain('test-client-secret-value');
      expect(serialized).not.toContain('test-webhook-secret-value');

      const metadata = authService.getAppMetadata();
      expect(metadata).not.toHaveProperty('privateKey');
      expect(metadata).not.toHaveProperty('clientSecret');
      expect(metadata).not.toHaveProperty('webhookSecret');
    });

    it('redacts PEM blocks, bearer tokens, and explicit secret strings in errors', () => {
      const { privateKey } = generateTestRsaKeyPair();
      const rawMessage = `Failed with Bearer ghs_secretToken123 and key ${privateKey} and secret my_secret_99`;
      const sanitized = redactGitHubSecrets(rawMessage, ['my_secret_99']);

      expect(sanitized).not.toContain('ghs_secretToken123');
      expect(sanitized).not.toContain('BEGIN RSA PRIVATE KEY');
      expect(sanitized).not.toContain('my_secret_99');
      expect(sanitized).toContain('Bearer [REDACTED]');
      expect(sanitized).toContain('[REDACTED_PRIVATE_KEY]');

      const apiError = new GitHubApiError('Bad token Bearer secret_abc_123', 401, 401, [
        'secret_abc_123',
      ]);
      expect(apiError.message).not.toContain('secret_abc_123');
    });
  });

  describe('GitHub App Authentication & Dependency Boundaries', () => {
    it('signs valid RS256 GitHub App JWTs verifiable with the corresponding public key', () => {
      const { privateKey, publicKey } = generateTestRsaKeyPair();
      const parsed = parseGitHubEnv(buildValidGitHubEnv(privateKey));
      const integration = createGitHubIntegration(parsed);

      const now = new Date('2026-12-04T12:00:00.000Z');
      const appJwt = integration.authProvider.createAppJwt(now);

      const verified = jwt.verify(appJwt.token, publicKey, {
        algorithms: ['RS256'],
        clockTimestamp: Math.floor(now.getTime() / 1000),
      }) as jwt.JwtPayload;

      expect(verified.iss).toBe('987654');
      expect(appJwt.expiresAt.getTime()).toBeGreaterThan(appJwt.issuedAt.getTime());
      expect(integration.installationService.getStatus()).toEqual({
        configured: true,
        appName: 'shipit-local-app',
      });
    });

    it('supports dependency injection of GitHubApiClient without external network calls', async () => {
      const { privateKey } = generateTestRsaKeyPair();
      const parsed = parseGitHubEnv(buildValidGitHubEnv(privateKey));

      const mockClient: GitHubApiClient = {
        request: vi.fn().mockResolvedValue({
          status: 200,
          data: { ok: true },
          headers: {},
        }),
      };

      const integration = createGitHubIntegration(parsed, { apiClient: mockClient });
      expect(integration.apiClient).toBe(mockClient);
      expect(integration.installationService.getClientBoundary()).toBe(mockClient);

      const res = await integration.apiClient.request<{ ok: boolean }>({
        method: 'GET',
        path: '/app',
        bearerToken: 'mock-jwt',
      });
      expect(res.data.ok).toBe(true);
    });

    it('redacts bearer token when FetchGitHubApiClient handles HTTP or network errors', async () => {
      const secretBearer = 'ghs_do_not_leak_this_token';
      const mockFetch: typeof fetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ message: `Rejected Bearer ${secretBearer}` }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );

      const client = new FetchGitHubApiClient({ fetchFn: mockFetch });

      let caughtHttpError: unknown;
      try {
        await client.request({
          method: 'GET',
          path: '/app',
          bearerToken: secretBearer,
        });
      } catch (err) {
        caughtHttpError = err;
      }

      expect(caughtHttpError).toBeInstanceOf(GitHubApiError);
      expect((caughtHttpError as GitHubApiError).upstreamStatus).toBe(401);
      expect((caughtHttpError as GitHubApiError).message).not.toContain(secretBearer);

      // Also verify network error redaction
      const failingFetch: typeof fetch = vi
        .fn()
        .mockRejectedValue(new Error(`Socket error using ${secretBearer}`));
      const failingClient = new FetchGitHubApiClient({ fetchFn: failingFetch });

      let caughtNetworkError: unknown;
      try {
        await failingClient.request({
          method: 'GET',
          path: '/app',
          bearerToken: secretBearer,
        });
      } catch (err) {
        caughtNetworkError = err;
      }

      expect(caughtNetworkError).toBeInstanceOf(GitHubApiError);
      expect((caughtNetworkError as GitHubApiError).message).not.toContain(secretBearer);
    });
  });
});

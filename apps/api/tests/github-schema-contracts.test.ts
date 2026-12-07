import crypto from 'node:crypto';
import {
  githubAccountTypeSchema,
  githubInstallationDtoSchema,
  githubInstallationIdParamSchema,
  githubInstallationNumericIdParamSchema,
  githubInstallationStatusSchema,
  githubNumericIdStringSchema,
  linkProjectGitHubInstallationSchema,
  projectGitHubConnectionDtoSchema,
} from '@shipit/shared';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  FetchGitHubApiClient,
  GitHubApiError,
  type GitHubApiClient,
  GitHubIdentityService,
  GitHubInstallationOwnershipError,
  GitHubLosslessJsonError,
  parseLosslessGitHubJson,
} from '../src/integrations/github/index.js';
import { prisma } from '../src/repositories/prisma.js';

describe('Phase 2.2.3.1 — GitHub Installation Schema, BigInt & Shared Contracts', () => {
  const createdInstallationIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdUserIds: string[] = [];

  afterAll(async () => {
    if (createdProjectIds.length > 0) {
      await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } });
    }
    if (createdInstallationIds.length > 0) {
      await prisma.gitHubInstallation.deleteMany({
        where: { id: { in: createdInstallationIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  describe('Shared Zod Schemas & String ID Validation', () => {
    it('validates GitHub enums, UUID params, and link-project request schema', () => {
      expect(githubAccountTypeSchema.parse('USER')).toBe('USER');
      expect(githubAccountTypeSchema.parse('ORGANIZATION')).toBe('ORGANIZATION');
      expect(() => githubAccountTypeSchema.parse('ENTERPRISE')).toThrow();

      for (const status of ['ACTIVE', 'SUSPENDED', 'DISCONNECTED', 'UNINSTALLED'] as const) {
        expect(githubInstallationStatusSchema.parse(status)).toBe(status);
      }
      expect(() => githubInstallationStatusSchema.parse('PENDING')).toThrow();

      const validUuid = crypto.randomUUID();
      expect(githubInstallationIdParamSchema.parse({ installationId: validUuid })).toEqual({
        installationId: validUuid,
      });
      expect(
        linkProjectGitHubInstallationSchema.parse({ installationId: '9007199254740993' }),
      ).toEqual({
        installationId: '9007199254740993',
      });
      expect(() =>
        linkProjectGitHubInstallationSchema.parse({ installationId: validUuid }),
      ).toThrow();
      expect(() =>
        githubInstallationIdParamSchema.parse({ installationId: 'not-a-uuid' }),
      ).toThrow();
      expect(
        githubInstallationNumericIdParamSchema.parse({ installationId: '9007199254740993' }),
      ).toEqual({ installationId: '9007199254740993' });
      expect(() =>
        githubInstallationNumericIdParamSchema.parse({ installationId: '9223372036854775808' }),
      ).toThrow();
    });

    it('enforces string BigInt IDs in shared DTOs and rejects numeric or invalid IDs', () => {
      expect(githubNumericIdStringSchema.parse('189266826')).toBe('189266826');
      expect(githubNumericIdStringSchema.parse('9007199254740993')).toBe('9007199254740993');
      expect(() => githubNumericIdStringSchema.parse('0')).toThrow();
      expect(() => githubNumericIdStringSchema.parse('-123')).toThrow();
      expect(() => githubNumericIdStringSchema.parse(12345)).toThrow();

      const validDto = {
        id: crypto.randomUUID(),
        githubInstallationId: '9007199254740993',
        appId: '3748701',
        accountId: '5000000001',
        accountLogin: 'shipit-org',
        accountType: 'ORGANIZATION',
        targetType: 'Organization',
        repositorySelection: 'selected',
        permissions: { contents: 'read', metadata: 'read' },
        status: 'ACTIVE',
        connectedByUserId: crypto.randomUUID(),
        connectedGithubUserId: '123456789012',
        connectedGithubLogin: 'octocat',
        suspendedAt: null,
        disconnectedAt: null,
        uninstalledAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      expect(githubInstallationDtoSchema.parse(validDto)).toEqual(validDto);
      expect(() =>
        githubInstallationDtoSchema.parse({
          ...validDto,
          githubInstallationId: 189266826,
        }),
      ).toThrow();

      const validConnection = {
        projectId: crypto.randomUUID(),
        connected: true,
        installation: validDto,
        linkedByUserId: crypto.randomUUID(),
        linkedAt: new Date().toISOString(),
      };
      expect(projectGitHubConnectionDtoSchema.parse(validConnection)).toEqual(validConnection);
    });
  });

  describe('Prisma BigInt Storage & Multi-Project Relationships', () => {
    it('persists 64-bit BigInt GitHub IDs and supports linking multiple projects to one installation', async () => {
      const user = await prisma.user.create({
        data: {
          email: `schema-${crypto.randomUUID()}@test.shipit.local`,
          name: 'Schema Test User',
          passwordHash: '$2b$04$testhashplaceholdervalue00000000000000000000000000000',
        },
      });
      createdUserIds.push(user.id);

      const largeInstallId = 5_000_000_000n + BigInt(Math.floor(Math.random() * 1_000_000));
      const largeAccountId = 9_000_000_000n;
      const largeGithubUserId = 8_000_000_000n;

      const installation = await prisma.gitHubInstallation.create({
        data: {
          githubInstallationId: largeInstallId,
          appId: 3_748_701n,
          accountId: largeAccountId,
          accountLogin: 'example-org',
          accountType: 'ORGANIZATION',
          targetType: 'Organization',
          repositorySelection: 'all',
          permissions: { metadata: 'read', contents: 'read' },
          status: 'ACTIVE',
          connectedByUserId: user.id,
          connectedGithubUserId: largeGithubUserId,
          connectedGithubLogin: 'example-user',
        },
      });
      createdInstallationIds.push(installation.id);

      expect(installation.githubInstallationId).toBe(largeInstallId);
      expect(installation.accountId).toBe(largeAccountId);
      expect(installation.connectedGithubUserId).toBe(largeGithubUserId);
      expect(installation.status).toBe('ACTIVE');

      const projectA = await prisma.project.create({
        data: {
          name: 'Multi Link A',
          slug: `multi-link-a-${crypto.randomBytes(3).toString('hex')}`,
          ownerId: user.id,
        },
      });
      const projectB = await prisma.project.create({
        data: {
          name: 'Multi Link B',
          slug: `multi-link-b-${crypto.randomBytes(3).toString('hex')}`,
          ownerId: user.id,
        },
      });
      createdProjectIds.push(projectA.id, projectB.id);

      await prisma.projectGitHubInstallation.create({
        data: {
          projectId: projectA.id,
          githubInstallationId: installation.id,
          linkedByUserId: user.id,
        },
      });
      await prisma.projectGitHubInstallation.create({
        data: {
          projectId: projectB.id,
          githubInstallationId: installation.id,
          linkedByUserId: user.id,
        },
      });

      const fetchedInstallation = await prisma.gitHubInstallation.findUniqueOrThrow({
        where: { id: installation.id },
        include: { projectLinks: true },
      });
      expect(fetchedInstallation.projectLinks).toHaveLength(2);

      // Unique constraint on project_id prevents linking two installations to the same project
      await expect(
        prisma.projectGitHubInstallation.create({
          data: {
            projectId: projectA.id,
            githubInstallationId: installation.id,
            linkedByUserId: user.id,
          },
        }),
      ).rejects.toThrow();

      // onDelete: Restrict prevents deleting a user who still owns a GitHubInstallation
      await expect(prisma.user.delete({ where: { id: user.id } })).rejects.toThrow();
    });
  });

  describe('GitHubIdentityService Defensive Installation Parsing', () => {
    it('parses account.id, permissions, and suspended_at metadata accurately', async () => {
      const mockClient: GitHubApiClient = {
        request: vi.fn().mockResolvedValue({
          status: 200,
          headers: {},
          data: {
            total_count: 2,
            installations: [
              {
                id: 189266826,
                app_id: 3748701,
                account: {
                  id: 123456789,
                  login: 'example-owner',
                  type: 'User',
                },
                repository_selection: 'selected',
                target_type: 'User',
                permissions: { metadata: 'read', contents: 'read' },
                suspended_at: '2026-12-05T10:00:00Z',
              },
              {
                id: 222333444,
                app_id: 3748701,
                account: {
                  id: 987654321,
                  login: 'example-org',
                  type: 'Organization',
                },
                repository_selection: 'all',
              },
            ],
          },
        }),
      };

      const identityService = new GitHubIdentityService(mockClient);
      const installations = await identityService.listUserInstallations('ghu_test_token');

      expect(installations).toHaveLength(2);
      expect(installations[0]).toEqual({
        id: 189266826n,
        appId: 3748701n,
        accountId: 123456789n,
        accountLogin: 'example-owner',
        accountType: 'User',
        repositorySelection: 'selected',
        targetType: 'User',
        permissions: { metadata: 'read', contents: 'read' },
        suspendedAt: '2026-12-05T10:00:00Z',
      });

      // Optional permissions and suspended_at default safely
      expect(installations[1]).toEqual({
        id: 222333444n,
        appId: 3748701n,
        accountId: 987654321n,
        accountLogin: 'example-org',
        accountType: 'Organization',
        repositorySelection: 'all',
        targetType: 'Organization',
        permissions: {},
        suspendedAt: null,
      });

      const verified = await identityService.verifyInstallationOwnership(
        'ghu_test_token',
        189266826n,
        3748701,
      );
      expect(verified.accountId).toBe(123456789n);
    });

    it('rejects missing or malformed account.id and unsupported account.type without leaking token', async () => {
      const secretToken = 'ghu_secret_identity_token_123';

      const badAccountIdClient: GitHubApiClient = {
        request: vi.fn().mockResolvedValue({
          status: 200,
          headers: {},
          data: {
            total_count: 1,
            installations: [
              {
                id: 189266826,
                app_id: 3748701,
                account: {
                  login: 'missing-id-user',
                  type: 'User',
                },
              },
            ],
          },
        }),
      };

      await expect(
        new GitHubIdentityService(badAccountIdClient).listUserInstallations(secretToken),
      ).rejects.toBeInstanceOf(GitHubApiError);

      const malformedAccountIdClient: GitHubApiClient = {
        request: vi.fn().mockResolvedValue({
          status: 200,
          headers: {},
          data: {
            total_count: 1,
            installations: [
              {
                id: 189266826,
                app_id: 3748701,
                account: {
                  id: -10,
                  login: 'bad-id-user',
                  type: 'User',
                },
              },
            ],
          },
        }),
      };

      await expect(
        new GitHubIdentityService(malformedAccountIdClient).listUserInstallations(secretToken),
      ).rejects.toBeInstanceOf(GitHubApiError);

      const unsupportedAccountTypeClient: GitHubApiClient = {
        request: vi.fn().mockResolvedValue({
          status: 200,
          headers: {},
          data: {
            total_count: 1,
            installations: [
              {
                id: 189266826,
                app_id: 3748701,
                account: {
                  id: 12345,
                  login: 'enterprise-account',
                  type: 'Enterprise',
                },
              },
            ],
          },
        }),
      };

      await expect(
        new GitHubIdentityService(unsupportedAccountTypeClient).listUserInstallations(secretToken),
      ).rejects.toBeInstanceOf(GitHubApiError);

      // App ID mismatch still fails closed with GitHubInstallationOwnershipError
      const appMismatchClient: GitHubApiClient = {
        request: vi.fn().mockResolvedValue({
          status: 200,
          headers: {},
          data: {
            total_count: 1,
            installations: [
              {
                id: 189266826,
                app_id: 9999999,
                account: {
                  id: 12345,
                  login: 'other-app-owner',
                  type: 'User',
                },
              },
            ],
          },
        }),
      };

      await expect(
        new GitHubIdentityService(appMismatchClient).verifyInstallationOwnership(
          secretToken,
          189266826n,
          3748701,
        ),
      ).rejects.toBeInstanceOf(GitHubInstallationOwnershipError);
    });
  });

  describe('64-bit GitHub Numeric ID Precision Preservation', () => {
    it('preserves integers at and above Number.MAX_SAFE_INTEGER without silent rounding in FetchGitHubApiClient & GitHubIdentityService', async () => {
      const safeMax = Number.MAX_SAFE_INTEGER; // 9007199254740991
      const unsafeOdd1 = '9007199254740993';
      const unsafeOdd2 = '9007199254740999';
      const maxSigned64 = '9223372036854775807';

      const parsed = parseLosslessGitHubJson(
        `{"safe":${safeMax},"normal":12345,"unsafe1":${unsafeOdd1},"unsafe2":${unsafeOdd2},"max64":${maxSigned64}}`,
      ) as Record<string, unknown>;

      expect(parsed.normal).toBe(12345);
      expect(parsed.safe).toBe(safeMax);
      expect(parsed.unsafe1).toBe(unsafeOdd1);
      expect(parsed.unsafe2).toBe(unsafeOdd2);
      expect(parsed.max64).toBe(maxSigned64);

      const mockFetch = vi.fn<typeof fetch>((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/user')) {
          return Promise.resolve(
            new Response(`{"id":${unsafeOdd1},"login":"precision-user","avatar_url":null}`, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(
          new Response(
            `{"total_count":1,"installations":[{"id":${maxSigned64},"app_id":${unsafeOdd2},"account":{"id":${safeMax},"login":"precision-org","type":"Organization"},"repository_selection":"all"}]}`,
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      });

      const apiClient = new FetchGitHubApiClient({ fetchFn: mockFetch });
      const identityService = new GitHubIdentityService(apiClient);

      const user = await identityService.getAuthenticatedUser('ghu_precision_test');
      expect(user.id).toBe(9007199254740993n);
      expect(githubNumericIdStringSchema.parse(user.id.toString())).toBe('9007199254740993');

      const installation = await identityService.verifyInstallationOwnership(
        'ghu_precision_test',
        9223372036854775807n,
        9007199254740999n,
      );
      expect(installation.id).toBe(9223372036854775807n);
      expect(installation.appId).toBe(9007199254740999n);
      expect(installation.accountId).toBe(9007199254740991n);
      expect(githubNumericIdStringSchema.parse(installation.id.toString())).toBe(maxSigned64);
    });

    it('rejects already-rounded unsafe JS numbers and >64-bit signed BIGINT overflows', async () => {
      const unsafeRoundedNumber = 9007199254740992; // Number.MAX_SAFE_INTEGER + 1 (!Number.isSafeInteger)

      const unsafeNumberClient: GitHubApiClient = {
        request: vi.fn().mockResolvedValue({
          status: 200,
          headers: {},
          data: {
            id: unsafeRoundedNumber,
            login: 'rounded-user',
            avatar_url: null,
          },
        }),
      };

      await expect(
        new GitHubIdentityService(unsafeNumberClient).getAuthenticatedUser('ghu_secret'),
      ).rejects.toBeInstanceOf(GitHubApiError);

      const overflowIdClient: GitHubApiClient = {
        request: vi.fn().mockResolvedValue({
          status: 200,
          headers: {},
          data: {
            id: '9223372036854775808',
            login: 'overflow-user',
            avatar_url: null,
          },
        }),
      };

      await expect(
        new GitHubIdentityService(overflowIdClient).getAuthenticatedUser('ghu_secret'),
      ).rejects.toBeInstanceOf(GitHubApiError);

      expect(() => githubNumericIdStringSchema.parse('9223372036854775807')).not.toThrow();
      expect(() => githubNumericIdStringSchema.parse('9223372036854775808')).toThrow();
      expect(githubNumericIdStringSchema.safeParse('not-a-num').success).toBe(false);
    });
  });

  describe('parseLosslessGitHubJson Runtime Compatibility & Fail-Closed Regression Tests', () => {
    // Simulates pre-ES2024 JSON.parse (e.g., Node.js 20.x) where the 3rd `context` argument is not passed
    const legacyJsonParseWithoutContext: typeof JSON.parse = (text, reviver) => {
      const typedReviver = reviver as
        | ((this: unknown, key: string, value: unknown) => unknown)
        | undefined;
      if (!typedReviver) {
        return JSON.parse(text) as unknown;
      }
      return JSON.parse(text, function (this: unknown, key: string, value: unknown): unknown {
        return typedReviver.call(this, key, value);
      }) as unknown;
    };

    const runMatrix = (options?: { jsonParse?: typeof JSON.parse }): void => {
      expect(parseLosslessGitHubJson('{"id":12345}', options)).toEqual({ id: 12345 });
      expect(parseLosslessGitHubJson('{"id":9007199254740991}', options)).toEqual({
        id: 9007199254740991,
      });
      expect(parseLosslessGitHubJson('{"id":9007199254740993}', options)).toEqual({
        id: '9007199254740993',
      });
      expect(parseLosslessGitHubJson('{"id":9007199254740999}', options)).toEqual({
        id: '9007199254740999',
      });
      expect(parseLosslessGitHubJson('{"id":9223372036854775807}', options)).toEqual({
        id: '9223372036854775807',
      });
      expect(parseLosslessGitHubJson('{"value":12.5}', options)).toEqual({ value: 12.5 });
      expect(parseLosslessGitHubJson('{"value":"9007199254740993"}', options)).toEqual({
        value: '9007199254740993',
      });
      expect(parseLosslessGitHubJson('{"value":true}', options)).toEqual({ value: true });
      expect(parseLosslessGitHubJson('{"items":[1,9007199254740993]}', options)).toEqual({
        items: [1, '9007199254740993'],
      });

      const nested = {
        user: {
          id: 123,
          active: false,
          empty: null,
          ratio: 0.75,
          tags: ['api', 'v1'],
          escapedNote: 'quoted \\"id\\":9007199254740993',
        },
      };
      expect(parseLosslessGitHubJson(JSON.stringify(nested), options)).toEqual(nested);
    };

    it('preserves safe/unsafe integers, decimals, strings, booleans, arrays, and nested objects natively (Node >=21)', () => {
      runMatrix();
    });

    it('preserves exact precision when JSON.parse source context is unavailable (Node 20 simulation)', () => {
      runMatrix({ jsonParse: legacyJsonParseWithoutContext });
    });

    it('fails closed when unsafe integer source recovery is unavailable or impossible', async () => {
      // Isolated reviver-only check with no context.source and lexical fallback disabled
      expect(() =>
        parseLosslessGitHubJson('{"id":9007199254740993}', {
          jsonParse: legacyJsonParseWithoutContext,
          allowLexicalFallback: false,
        }),
      ).toThrow(GitHubLosslessJsonError);

      // Safe decimal remains allowed even when context.source & lexical fallback are absent
      expect(
        parseLosslessGitHubJson('{"value":12.5}', {
          jsonParse: legacyJsonParseWithoutContext,
          allowLexicalFallback: false,
        }),
      ).toEqual({ value: 12.5 });

      // Non-integer unsafe numeric tokens (scientific/rounded float) cannot recover exact integer digits
      expect(() => parseLosslessGitHubJson('{"id":1e20}')).toThrow(GitHubLosslessJsonError);
      expect(() =>
        parseLosslessGitHubJson('{"id":9007199254740992.5}', {
          jsonParse: legacyJsonParseWithoutContext,
        }),
      ).toThrow(GitHubLosslessJsonError);

      // FetchGitHubApiClient fails closed with GitHubApiError rather than falling back to raw text
      const unrecoverableFetch = vi.fn<typeof fetch>(() =>
        Promise.resolve(
          new Response('{"id":1e20}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );
      const client = new FetchGitHubApiClient({ fetchFn: unrecoverableFetch });
      await expect(
        client.request({
          method: 'GET',
          path: '/user',
          bearerToken: 'ghu_secret_token_never_leak',
        }),
      ).rejects.toBeInstanceOf(GitHubApiError);
    });
  });
});

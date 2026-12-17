import { z } from 'zod';

export const GITHUB_ACCOUNT_TYPES = ['USER', 'ORGANIZATION'] as const;
export const GITHUB_INSTALLATION_STATUSES = [
  'ACTIVE',
  'SUSPENDED',
  'DISCONNECTED',
  'UNINSTALLED',
] as const;

export const githubAccountTypeSchema = z.enum(GITHUB_ACCOUNT_TYPES);
export const githubInstallationStatusSchema = z.enum(GITHUB_INSTALLATION_STATUSES);

const POSITIVE_INTEGER_STRING_PATTERN = /^[1-9][0-9]*$/;
const MAX_GITHUB_BIGINT = 9223372036854775807n;

export const githubNumericIdStringSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    if (!POSITIVE_INTEGER_STRING_PATTERN.test(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'GitHub ID must be a positive integer string',
      });
      return;
    }

    if (BigInt(value) > MAX_GITHUB_BIGINT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'GitHub ID exceeds 64-bit signed integer maximum',
      });
    }
  });

export const githubInstallationIdParamSchema = z.object({
  installationId: z.string().uuid('Invalid GitHub installation ID'),
});

export const githubInstallationNumericIdParamSchema = z.object({
  installationId: githubNumericIdStringSchema,
});

export const linkProjectGitHubInstallationSchema = z.object({
  installationId: githubNumericIdStringSchema,
});

export const githubInstallationDtoSchema = z.object({
  id: z.string().uuid(),
  githubInstallationId: githubNumericIdStringSchema,
  appId: githubNumericIdStringSchema,
  accountId: githubNumericIdStringSchema,
  accountLogin: z.string().min(1),
  accountType: githubAccountTypeSchema,
  targetType: z.string().min(1),
  repositorySelection: z.string().min(1),
  permissions: z.record(z.string(), z.string()),
  status: githubInstallationStatusSchema,
  connectedByUserId: z.string().uuid(),
  connectedGithubUserId: githubNumericIdStringSchema,
  connectedGithubLogin: z.string().min(1),
  suspendedAt: z.string().datetime().nullable(),
  disconnectedAt: z.string().datetime().nullable(),
  uninstalledAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const projectGitHubConnectionDtoSchema = z.object({
  projectId: z.string().uuid(),
  connected: z.boolean(),
  installation: githubInstallationDtoSchema.nullable(),
  linkedByUserId: z.string().uuid().nullable(),
  linkedAt: z.string().datetime().nullable(),
});

export const GITHUB_REPOSITORY_VISIBILITIES = ['all', 'public', 'private'] as const;
export const githubRepositoryVisibilitySchema = z.enum(GITHUB_REPOSITORY_VISIBILITIES);
export const MAX_GITHUB_DISCOVERY_PAGE = 2000;

export const listInstallationRepositoriesQuerySchema = z.object({
  page: z.coerce
    .number()
    .int()
    .min(1, 'Page must be at least 1')
    .max(MAX_GITHUB_DISCOVERY_PAGE, `Page must not exceed ${MAX_GITHUB_DISCOVERY_PAGE}`)
    .default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1, 'Limit must be at least 1')
    .max(50, 'Limit must not exceed 50')
    .default(20),
  search: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().max(100, 'Search query must not exceed 100 characters').optional(),
  ),
  visibility: githubRepositoryVisibilitySchema.default('all'),
  includeArchived: z.preprocess((value) => {
    if (value === undefined || value === '') {
      return true;
    }
    if (typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (normalized === 'true' || normalized === '1') {
        return true;
      }
      if (normalized === 'false' || normalized === '0') {
        return false;
      }
    }
    return value;
  }, z.boolean()),
});

export const githubRepositoryDtoSchema = z.object({
  id: githubNumericIdStringSchema,
  nodeId: z.string().min(1).nullable(),
  name: z.string().min(1),
  fullName: z.string().min(1),
  ownerLogin: z.string().min(1),
  ownerType: githubAccountTypeSchema,
  description: z.string().nullable(),
  isPrivate: z.boolean(),
  defaultBranch: z.string().min(1),
  htmlUrl: z.string().url(),
  archived: z.boolean(),
  disabled: z.boolean(),
});

export const githubDiscoveryTruncationMetaSchema = z.object({
  truncated: z.boolean(),
  maxPages: z.number().int().positive(),
  fetchedPages: z.number().int().nonnegative(),
  upstreamTotalCount: z.number().int().nonnegative(),
});

export const paginatedGitHubRepositoriesResponseSchema = z.object({
  items: z.array(githubRepositoryDtoSchema),
  pagination: z.object({
    page: z.number().int().min(1),
    limit: z.number().int().min(1).max(50),
    total: z.number().int().nonnegative(),
    totalPages: z.number().int().min(1),
    hasNextPage: z.boolean(),
    hasPreviousPage: z.boolean(),
  }),
  discovery: githubDiscoveryTruncationMetaSchema,
});

export const PROJECT_GITHUB_REPOSITORY_SYNC_STATUSES = [
  'ACTIVE',
  'ARCHIVED',
  'DISABLED',
  'INACCESSIBLE',
  'DELETED',
  'INSTALLATION_INACTIVE',
] as const;

export const projectGitHubRepositorySyncStatusSchema = z.enum(
  PROJECT_GITHUB_REPOSITORY_SYNC_STATUSES,
);

export const selectProjectGitHubRepositorySchema = z.object({
  repositoryId: githubNumericIdStringSchema,
});

export const selectedProjectGitHubRepositoryDtoSchema = z.object({
  id: githubNumericIdStringSchema,
  name: z.string().min(1),
  fullName: z.string().min(1),
  ownerLogin: z.string().min(1),
  ownerType: githubAccountTypeSchema,
  description: z.string().nullable(),
  isPrivate: z.boolean(),
  defaultBranch: z.string().min(1),
  htmlUrl: z.string().url(),
  archived: z.boolean(),
  disabled: z.boolean(),
  syncStatus: projectGitHubRepositorySyncStatusSchema,
});

export const PROJECT_GITHUB_REPOSITORY_SYNC_OUTCOMES = ['SYNCED', 'INACCESSIBLE'] as const;

export const projectGitHubRepositorySyncOutcomeSchema = z.enum(
  PROJECT_GITHUB_REPOSITORY_SYNC_OUTCOMES,
);

export const PROJECT_GITHUB_REPOSITORY_SYNC_STATES = [
  'NEVER_SYNCED',
  'IN_PROGRESS',
  'SUCCEEDED',
  'FAILED',
] as const;

export const projectGitHubRepositorySyncStateSchema = z.enum(
  PROJECT_GITHUB_REPOSITORY_SYNC_STATES,
);

export const GITHUB_SYNC_FAILURE_CODES = [
  'AUTHENTICATION_FAILED',
  'AUTHORIZATION_FAILED',
  'RATE_LIMITED',
  'NETWORK_TIMEOUT',
  'CONNECTION_FAILED',
  'UPSTREAM_SERVER_ERROR',
  'INVALID_UPSTREAM_RESPONSE',
  'DISCOVERY_TRUNCATED',
  'INSTALLATION_INACTIVE',
  'REPOSITORY_INACCESSIBLE',
  'REPOSITORY_DELETED',
  'PERSISTENCE_FAILED',
  'SYNC_INTERRUPTED',
  'NOT_CONFIGURED',
  'SYNC_CONFLICT',
] as const;

export const githubSyncFailureCodeSchema = z.enum(GITHUB_SYNC_FAILURE_CODES);

export const projectGitHubRepositorySyncTelemetryDtoSchema = z.object({
  state: projectGitHubRepositorySyncStateSchema,
  lastAttemptAt: z.string().datetime().nullable(),
  lastSuccessfulAt: z.string().datetime().nullable(),
  lastFailedAt: z.string().datetime().nullable(),
  lastErrorCode: githubSyncFailureCodeSchema.nullable(),
  lastErrorMessage: z.string().nullable(),
  retryable: z.boolean(),
  attemptCount: z.number().int().nonnegative(),
});

export const projectGitHubRepositoryConnectionDtoSchema = z.object({
  projectId: z.string().uuid(),
  selected: z.boolean(),
  repository: selectedProjectGitHubRepositoryDtoSchema.nullable(),
  selectedByUserId: z.string().uuid().nullable(),
  selectedAt: z.string().datetime().nullable(),
  sync: projectGitHubRepositorySyncTelemetryDtoSchema.nullable(),
});

export const projectGitHubRepositorySyncResponseDtoSchema = z.object({
  projectId: z.string().uuid(),
  synced: z.boolean(),
  outcome: projectGitHubRepositorySyncOutcomeSchema,
  message: z.string().min(1),
  repository: selectedProjectGitHubRepositoryDtoSchema,
  selectedByUserId: z.string().uuid(),
  selectedAt: z.string().datetime(),
  lastSyncedAt: z.string().datetime(),
  sync: projectGitHubRepositorySyncTelemetryDtoSchema,
});

export type GitHubAccountType = z.infer<typeof githubAccountTypeSchema>;
export type GitHubInstallationStatus = z.infer<typeof githubInstallationStatusSchema>;
export type GitHubRepositoryVisibility = z.infer<typeof githubRepositoryVisibilitySchema>;
export type ProjectGitHubRepositorySyncStatus = z.infer<
  typeof projectGitHubRepositorySyncStatusSchema
>;
export type ProjectGitHubRepositorySyncOutcome = z.infer<
  typeof projectGitHubRepositorySyncOutcomeSchema
>;
export type ProjectGitHubRepositorySyncState = z.infer<
  typeof projectGitHubRepositorySyncStateSchema
>;
export type GitHubSyncFailureCode = z.infer<typeof githubSyncFailureCodeSchema>;
export type GitHubInstallationIdParam = z.infer<typeof githubInstallationIdParamSchema>;
export type GitHubInstallationNumericIdParam = z.infer<
  typeof githubInstallationNumericIdParamSchema
>;
export type LinkProjectGitHubInstallationInput = z.infer<
  typeof linkProjectGitHubInstallationSchema
>;
export type SelectProjectGitHubRepositoryInput = z.infer<
  typeof selectProjectGitHubRepositorySchema
>;
export type ListInstallationRepositoriesQuery = z.infer<
  typeof listInstallationRepositoriesQuerySchema
>;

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

export type GitHubAccountType = z.infer<typeof githubAccountTypeSchema>;
export type GitHubInstallationStatus = z.infer<typeof githubInstallationStatusSchema>;
export type GitHubInstallationIdParam = z.infer<typeof githubInstallationIdParamSchema>;
export type GitHubInstallationNumericIdParam = z.infer<
  typeof githubInstallationNumericIdParamSchema
>;
export type LinkProjectGitHubInstallationInput = z.infer<
  typeof linkProjectGitHubInstallationSchema
>;

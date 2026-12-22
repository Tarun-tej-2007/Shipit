import { z } from 'zod';
import { githubNumericIdStringSchema } from './github.schema.js';

export const DEPLOYMENT_FRAMEWORKS = [
  'NONE',
  'NEXTJS',
  'VITE',
  'REACT',
  'NODE',
  'EXPRESS',
  'NESTJS',
  'FASTAPI',
  'DJANGO',
  'GO',
  'RUST',
  'DOCKER',
  'STATIC',
  'CUSTOM',
] as const;

export const DEPLOYMENT_RUNTIMES = [
  'NODEJS',
  'PYTHON',
  'GO',
  'RUST',
  'DOCKER',
  'STATIC',
  'CUSTOM',
] as const;

export const DEPLOYMENT_PACKAGE_MANAGERS = [
  'NPM',
  'PNPM',
  'YARN',
  'BUN',
  'PIP',
  'POETRY',
  'UV',
  'GO',
  'CARGO',
  'NONE',
] as const;

export const PROJECT_ENVIRONMENT_TYPES = ['DEVELOPMENT', 'PREVIEW', 'PRODUCTION'] as const;

export const RESERVED_ENVIRONMENT_VARIABLE_NAMES = [
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'TERM',
  'PWD',
  'HOST',
  'PORT',
  'IFS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_ENV',
  'NODE_OPTIONS',
  'PYTHONPATH',
  'GOPATH',
  'RUSTFLAGS',
  'DATABASE_URL',
  'TEST_DATABASE_URL',
  'REDIS_URL',
  'JWT_ACCESS_SECRET',
  'ENV_VAR_ENCRYPTION_KEY',
  'ENV_VAR_ENCRYPTION_KEYS',
  'ENV_VAR_ENCRYPTION_PREVIOUS_KEYS',
  'GITHUB_APP_ID',
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_CLIENT_SECRET',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
] as const;

const RESERVED_ENV_NAME_SET = new Set<string>(RESERVED_ENVIRONMENT_VARIABLE_NAMES);
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const VALID_RELATIVE_PATH_CHAR_PATTERN = /^[A-Za-z0-9._/@-]+$/;
const VALID_RUNTIME_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/;
const VALID_ENV_VAR_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/;

function isSafeRelativePath(value: string, allowDotRoot: boolean): boolean {
  if (value.length === 0 || CONTROL_CHAR_PATTERN.test(value)) {
    return false;
  }
  if (value.startsWith('/') || value.includes('\\') || value.includes('//')) {
    return false;
  }
  if (!VALID_RELATIVE_PATH_CHAR_PATTERN.test(value)) {
    return false;
  }
  if (value === '.') {
    return allowDotRoot;
  }
  const normalized = value.replace(/\/+$/, '');
  if (normalized.length === 0) {
    return false;
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      return false;
    }
  }
  return true;
}

export const deploymentFrameworkSchema = z.enum(DEPLOYMENT_FRAMEWORKS);
export const deploymentRuntimeSchema = z.enum(DEPLOYMENT_RUNTIMES);
export const deploymentPackageManagerSchema = z.enum(DEPLOYMENT_PACKAGE_MANAGERS);
export const projectEnvironmentTypeSchema = z.enum(PROJECT_ENVIRONMENT_TYPES);

export const deploymentRootDirectorySchema = z
  .string()
  .trim()
  .min(1, 'Root directory cannot be empty')
  .max(200, 'Root directory must not exceed 200 characters')
  .refine((val) => isSafeRelativePath(val, true), {
    message: 'Root directory must be a safe relative path without traversal segments or leading slashes',
  });

export const deploymentOutputDirectorySchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z
    .string()
    .trim()
    .max(200, 'Output directory must not exceed 200 characters')
    .refine((val) => isSafeRelativePath(val, false), {
      message:
        'Output directory must be a safe relative path without traversal segments or leading slashes',
    })
    .nullable(),
);

export const deploymentCommandSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z
    .string()
    .trim()
    .max(300, 'Command must not exceed 300 characters')
    .refine((val) => !CONTROL_CHAR_PATTERN.test(val), {
      message: 'Command cannot contain newlines or control characters',
    })
    .nullable(),
);

export const deploymentRuntimeVersionSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z
    .string()
    .trim()
    .regex(
      VALID_RUNTIME_VERSION_PATTERN,
      'Runtime version may only contain letters, digits, dots, underscores, plus, or hyphens (max 32 chars)',
    )
    .nullable(),
);

const buildMetadataValueSchema = z.union([
  z
    .string()
    .max(256, 'Metadata string value must not exceed 256 characters')
    .refine((val) => !val.includes('\0'), 'Metadata value cannot contain null bytes'),
  z.number().finite('Metadata numeric value must be finite'),
  z.boolean(),
  z.null(),
]);

export const deploymentBuildMetadataSchema = z
  .record(
    z
      .string()
      .trim()
      .min(1, 'Metadata key cannot be empty')
      .max(64, 'Metadata key must not exceed 64 characters')
      .regex(/^[A-Za-z0-9_.-]+$/, 'Metadata key contains invalid characters')
      .refine(
        (key) => key !== '__proto__' && key !== 'constructor' && key !== 'prototype',
        'Disallowed metadata key',
      ),
    buildMetadataValueSchema,
  )
  .refine((obj) => Object.keys(obj).length <= 32, {
    message: 'Build metadata cannot exceed 32 entries',
  });

export const deploymentConfigFieldsSchema = z.object({
  framework: deploymentFrameworkSchema,
  runtime: deploymentRuntimeSchema,
  runtimeVersion: deploymentRuntimeVersionSchema,
  packageManager: deploymentPackageManagerSchema.nullable(),
  installCommand: deploymentCommandSchema,
  buildCommand: deploymentCommandSchema,
  startCommand: deploymentCommandSchema,
  rootDirectory: deploymentRootDirectorySchema,
  outputDirectory: deploymentOutputDirectorySchema,
  buildMetadata: deploymentBuildMetadataSchema,
});

export const updateProjectDeploymentConfigSchema = deploymentConfigFieldsSchema
  .partial()
  .refine((data) => Object.values(data).some((val) => val !== undefined), {
    message: 'At least one deployment configuration field must be provided',
  });

export const environmentDeploymentOverridesSchema = z
  .object({
    runtimeVersion: deploymentRuntimeVersionSchema.optional(),
    installCommand: deploymentCommandSchema.optional(),
    buildCommand: deploymentCommandSchema.optional(),
    startCommand: deploymentCommandSchema.optional(),
    rootDirectory: deploymentRootDirectorySchema.optional(),
    outputDirectory: deploymentOutputDirectorySchema.optional(),
  })
  .strict();

export const projectEnvironmentSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2, 'Environment slug must be at least 2 characters long')
  .max(48, 'Environment slug must not exceed 48 characters')
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/,
    'Environment slug may only contain lowercase letters, numbers, and hyphens',
  );

const environmentBranchSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z
    .string()
    .trim()
    .min(1)
    .max(100, 'Branch name must not exceed 100 characters')
    .regex(/^[a-zA-Z0-9._/-]+$/, 'Branch name contains invalid characters')
    .nullable(),
);

export const createProjectEnvironmentSchema = z.object({
  type: projectEnvironmentTypeSchema,
  name: z
    .string()
    .trim()
    .min(2, 'Environment name must be at least 2 characters long')
    .max(64, 'Environment name must not exceed 64 characters'),
  slug: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    projectEnvironmentSlugSchema.optional(),
  ),
  description: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().trim().max(300, 'Description must not exceed 300 characters').nullable().optional(),
  ),
  branch: environmentBranchSchema.optional(),
  autoDeploy: z.boolean().optional().default(false),
  isDefault: z.boolean().optional(),
  deploymentConfigOverrides: environmentDeploymentOverridesSchema.optional().default({}),
});

export const updateProjectEnvironmentSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Environment name must be at least 2 characters long')
      .max(64, 'Environment name must not exceed 64 characters')
      .optional(),
    description: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
      z.string().trim().max(300, 'Description must not exceed 300 characters').nullable().optional(),
    ),
    branch: environmentBranchSchema.optional(),
    autoDeploy: z.boolean().optional(),
    isDefault: z.boolean().optional(),
    deploymentConfigOverrides: environmentDeploymentOverridesSchema.optional(),
  })
  .refine((data) => Object.values(data).some((val) => val !== undefined), {
    message: 'At least one environment field must be provided to update',
  });

export const projectEnvironmentParamsSchema = z.object({
  projectId: z.string().uuid('Invalid project ID'),
  environmentId: z.string().uuid('Invalid environment ID'),
});

export const projectEnvironmentVariableParamsSchema = z.object({
  projectId: z.string().uuid('Invalid project ID'),
  environmentId: z.string().uuid('Invalid environment ID'),
  variableId: z.string().uuid('Invalid environment variable ID'),
});

export const environmentVariableKeySchema = z
  .string()
  .trim()
  .regex(
    VALID_ENV_VAR_KEY_PATTERN,
    'Variable name must start with A-Z and contain only uppercase letters, digits, and underscores (max 128 chars)',
  )
  .refine((key) => !key.startsWith('SHIPIT_'), {
    message: 'Variable names starting with SHIPIT_ are reserved for platform internals',
  })
  .refine((key) => !RESERVED_ENV_NAME_SET.has(key), {
    message: 'This environment variable name is reserved by the platform or runtime',
  });

export const environmentVariableValueSchema = z
  .string()
  .max(16_384, 'Variable value must not exceed 16384 characters')
  .refine((val) => !val.includes('\0'), {
    message: 'Variable value cannot contain null bytes',
  });

export const createEnvironmentVariableSchema = z.object({
  key: environmentVariableKeySchema,
  value: environmentVariableValueSchema,
  isSecret: z.boolean().default(true),
});

export const updateEnvironmentVariableSchema = z
  .object({
    key: environmentVariableKeySchema.optional(),
    value: environmentVariableValueSchema.optional(),
    isSecret: z.boolean().optional(),
  })
  .refine((data) => Object.values(data).some((val) => val !== undefined), {
    message: 'At least one variable field (key, value, or isSecret) must be provided',
  });

export const projectDeploymentConfigDtoSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  projectGitHubRepositoryId: z.string().uuid().nullable(),
  githubRepositoryId: githubNumericIdStringSchema.nullable(),
  repositoryFullName: z.string().nullable(),
  framework: deploymentFrameworkSchema,
  runtime: deploymentRuntimeSchema,
  runtimeVersion: z.string().nullable(),
  packageManager: deploymentPackageManagerSchema.nullable(),
  installCommand: z.string().nullable(),
  buildCommand: z.string().nullable(),
  startCommand: z.string().nullable(),
  rootDirectory: z.string(),
  outputDirectory: z.string().nullable(),
  buildMetadata: deploymentBuildMetadataSchema,
  updatedByUserId: z.string().uuid(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const projectDeploymentConfigConnectionDtoSchema = z.object({
  projectId: z.string().uuid(),
  configured: z.boolean(),
  config: projectDeploymentConfigDtoSchema.nullable(),
});

export const projectEnvironmentDtoSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  type: projectEnvironmentTypeSchema,
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  branch: z.string().nullable(),
  autoDeploy: z.boolean(),
  isDefault: z.boolean(),
  deploymentConfigOverrides: environmentDeploymentOverridesSchema,
  variableCount: z.number().int().nonnegative(),
  createdByUserId: z.string().uuid(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const environmentVariableDtoSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  environmentId: z.string().uuid(),
  key: z.string(),
  isSecret: z.boolean(),
  value: z.string().nullable(),
  maskedValue: z.string().nullable(),
  createdByUserId: z.string().uuid(),
  updatedByUserId: z.string().uuid(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const DEPLOYMENT_STATUSES = [
  'QUEUED',
  'CLAIMED',
  'RUNNING',
  'CANCELLING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
] as const;

export const deploymentStatusSchema = z.enum(DEPLOYMENT_STATUSES);

export const DEPLOYMENT_EVENT_TYPES = [
  'DEPLOYMENT_QUEUED',
  'DEPLOYMENT_CLAIMED',
  'DEPLOYMENT_STARTED',
  'DEPLOYMENT_LEASE_EXPIRED',
  'DEPLOYMENT_RETRY_SCHEDULED',
  'DEPLOYMENT_CANCELLATION_REQUESTED',
  'DEPLOYMENT_CANCELLED',
  'DEPLOYMENT_SUCCEEDED',
  'DEPLOYMENT_FAILED',
  'DEPLOYMENT_ARTIFACT_UPLOADED',
  'DEPLOYMENT_ARTIFACT_FAILED',
] as const;

export const deploymentEventTypeSchema = z.enum(DEPLOYMENT_EVENT_TYPES);

export const DEPLOYMENT_EVENT_ACTOR_TYPES = ['USER', 'WORKER', 'SYSTEM'] as const;

export const deploymentEventActorTypeSchema = z.enum(DEPLOYMENT_EVENT_ACTOR_TYPES);

export const ARTIFACT_STORAGE_PROVIDERS = ['LOCAL', 'S3'] as const;
export const artifactStorageProviderSchema = z.enum(ARTIFACT_STORAGE_PROVIDERS);

export const DEPLOYMENT_ARTIFACT_STATES = [
  'UPLOADING',
  'AVAILABLE',
  'FAILED',
  'DELETED',
  'EXPIRED',
] as const;
export const deploymentArtifactStateSchema = z.enum(DEPLOYMENT_ARTIFACT_STATES);

const SAFE_GIT_REF_PATTERN = /^[A-Za-z0-9._/-]{1,200}$/;

function isSafeGitRef(value: string): boolean {
  if (!SAFE_GIT_REF_PATTERN.test(value)) {
    return false;
  }
  if (
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.startsWith('-') ||
    value.startsWith('.') ||
    value.endsWith('.') ||
    value.endsWith('.lock') ||
    value.includes('..') ||
    value.includes('//')
  ) {
    return false;
  }
  return true;
}

export const deploymentGitRefSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .string()
    .trim()
    .min(1, 'Git reference cannot be empty')
    .max(200, 'Git reference must not exceed 200 characters')
    .refine(isSafeGitRef, 'Git reference contains invalid or unsafe path characters')
    .optional(),
);

export const deploymentIdempotencyKeySchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .string()
    .trim()
    .min(8, 'Idempotency key must be at least 8 characters long')
    .max(128, 'Idempotency key must not exceed 128 characters')
    .regex(
      /^[A-Za-z0-9._:-]+$/,
      'Idempotency key may only contain letters, digits, dots, underscores, colons, and hyphens',
    )
    .optional(),
);

export const deploymentCommitShaSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{40,64}$/, 'Commit SHA must be a valid full hexadecimal Git commit hash');

export const createProjectDeploymentSchema = z.object({
  environmentId: z.string().uuid('Invalid environment ID'),
  ref: deploymentGitRefSchema,
  idempotencyKey: deploymentIdempotencyKeySchema,
});

export const cancelProjectDeploymentSchema = z
  .object({
    reason: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
      z
        .string()
        .trim()
        .max(300, 'Cancellation reason must not exceed 300 characters')
        .refine((val) => !val.includes('\0'), 'Reason cannot contain null bytes')
        .optional(),
    ),
  })
  .optional()
  .default({});

export const projectDeploymentParamsSchema = z.object({
  projectId: z.string().uuid('Invalid project ID'),
  deploymentId: z.string().uuid('Invalid deployment ID'),
});

export const listProjectDeploymentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1, 'Page must be at least 1').default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1, 'Limit must be at least 1')
    .max(50, 'Limit must not exceed 50')
    .default(20),
  environmentId: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().uuid('Invalid environment ID').optional(),
  ),
  status: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    deploymentStatusSchema.optional(),
  ),
});

export const listDeploymentEventsQuerySchema = z.object({
  page: z.coerce.number().int().min(1, 'Page must be at least 1').default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1, 'Limit must be at least 1')
    .max(100, 'Limit must not exceed 100')
    .default(50),
});

export const deploymentActorUserDtoSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  email: z.string().email(),
});

export const deploymentEventDtoSchema = z.object({
  id: z.string().uuid(),
  deploymentId: z.string().uuid(),
  projectId: z.string().uuid(),
  sequence: z.number().int().positive(),
  type: deploymentEventTypeSchema,
  actorType: deploymentEventActorTypeSchema,
  actorUserId: z.string().uuid().nullable(),
  workerId: z.string().nullable(),
  message: z.string(),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  createdAt: z.string().datetime(),
});

export const deploymentBuildOutputSummarySchema = z.object({
  directory: z.string(),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  digestSha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export const deploymentArtifactDtoSchema = z.object({
  id: z.string().uuid(),
  deploymentId: z.string().uuid(),
  projectId: z.string().uuid(),
  attemptCount: z.number().int().positive(),
  storageProvider: artifactStorageProviderSchema,
  state: deploymentArtifactStateSchema,
  sha256Digest: z.string().regex(/^[a-f0-9]{64}$/),
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  totalBytes: z.number().int().nonnegative(),
  uncompressedBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  outputDirectory: z.string(),
  contentType: z.string(),
  failureCode: z.string().nullable(),
  failureMessage: z.string().nullable(),
  uploadedAt: z.string().datetime().nullable(),
  verifiedAt: z.string().datetime().nullable(),
  expiresAt: z.string().datetime().nullable(),
  deletedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const deploymentDtoSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  environmentId: z.string().uuid().nullable(),
  environmentType: projectEnvironmentTypeSchema,
  environmentName: z.string(),
  environmentSlug: z.string(),
  projectGitHubRepositoryId: z.string().uuid().nullable(),
  githubInstallationId: githubNumericIdStringSchema,
  githubRepositoryId: githubNumericIdStringSchema,
  repositoryOwner: z.string(),
  repositoryName: z.string(),
  repositoryFullName: z.string(),
  repositoryHtmlUrl: z.string().url(),
  repositoryIsPrivate: z.boolean(),
  repositoryDefaultBranch: z.string(),
  gitRef: z.string(),
  commitSha: deploymentCommitShaSchema,
  commitMessage: z.string().nullable(),
  status: deploymentStatusSchema,
  statusReason: z.string().nullable(),
  attemptCount: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  workerId: z.string().nullable(),
  failureCode: z.string().nullable(),
  failureMessage: z.string().nullable(),
  buildLogs: z.string().nullable(),
  buildLogsTruncated: z.boolean(),
  buildDurationMs: z.number().int().nonnegative().nullable(),
  outputSummary: deploymentBuildOutputSummarySchema.nullable(),
  artifact: deploymentArtifactDtoSchema.nullable(),
  framework: deploymentFrameworkSchema,
  runtime: deploymentRuntimeSchema,
  runtimeVersion: z.string().nullable(),
  packageManager: deploymentPackageManagerSchema.nullable(),
  installCommand: z.string().nullable(),
  buildCommand: z.string().nullable(),
  startCommand: z.string().nullable(),
  rootDirectory: z.string(),
  outputDirectory: z.string().nullable(),
  buildMetadata: deploymentBuildMetadataSchema,
  environmentConfigOverrides: environmentDeploymentOverridesSchema,
  createdByUser: deploymentActorUserDtoSchema,
  cancelledByUser: deploymentActorUserDtoSchema.nullable(),
  queuedAt: z.string().datetime(),
  claimedAt: z.string().datetime().nullable(),
  startedAt: z.string().datetime().nullable(),
  cancelRequestedAt: z.string().datetime().nullable(),
  cancelledAt: z.string().datetime().nullable(),
  finishedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type DeploymentStatus = z.infer<typeof deploymentStatusSchema>;
export type DeploymentEventType = z.infer<typeof deploymentEventTypeSchema>;
export type DeploymentEventActorType = z.infer<typeof deploymentEventActorTypeSchema>;
export type ArtifactStorageProviderType = z.infer<typeof artifactStorageProviderSchema>;
export type DeploymentArtifactState = z.infer<typeof deploymentArtifactStateSchema>;
export type CreateProjectDeploymentInput = z.infer<typeof createProjectDeploymentSchema>;
export type CancelProjectDeploymentInput = z.infer<typeof cancelProjectDeploymentSchema>;
export type ProjectDeploymentParams = z.infer<typeof projectDeploymentParamsSchema>;
export type ListProjectDeploymentsQuery = z.infer<typeof listProjectDeploymentsQuerySchema>;
export type ListDeploymentEventsQuery = z.infer<typeof listDeploymentEventsQuerySchema>;

export type DeploymentFramework = z.infer<typeof deploymentFrameworkSchema>;
export type DeploymentRuntime = z.infer<typeof deploymentRuntimeSchema>;
export type DeploymentPackageManager = z.infer<typeof deploymentPackageManagerSchema>;
export type ProjectEnvironmentType = z.infer<typeof projectEnvironmentTypeSchema>;
export type DeploymentBuildMetadata = z.infer<typeof deploymentBuildMetadataSchema>;
export type DeploymentBuildOutputSummary = z.infer<typeof deploymentBuildOutputSummarySchema>;
export type EnvironmentDeploymentOverrides = z.infer<typeof environmentDeploymentOverridesSchema>;
export type UpdateProjectDeploymentConfigInput = z.infer<
  typeof updateProjectDeploymentConfigSchema
>;
export type CreateProjectEnvironmentInput = z.infer<typeof createProjectEnvironmentSchema>;
export type UpdateProjectEnvironmentInput = z.infer<typeof updateProjectEnvironmentSchema>;
export type ProjectEnvironmentParams = z.infer<typeof projectEnvironmentParamsSchema>;
export type ProjectEnvironmentVariableParams = z.infer<
  typeof projectEnvironmentVariableParamsSchema
>;
export type CreateEnvironmentVariableInput = z.infer<typeof createEnvironmentVariableSchema>;
export type UpdateEnvironmentVariableInput = z.infer<typeof updateEnvironmentVariableSchema>;

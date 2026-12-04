import { z } from 'zod';

export const PROJECT_ROLES = ['OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER'] as const;

export const projectRoleSchema = z.enum(PROJECT_ROLES);

export const projectSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2, 'Project slug must be at least 2 characters long')
  .max(64, 'Project slug must not exceed 64 characters')
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/,
    'Slug must contain only lowercase letters, numbers, and hyphens, and cannot start or end with a hyphen',
  );

const branchNameSchema = z
  .string()
  .trim()
  .min(1, 'Default branch is required')
  .max(100, 'Default branch must not exceed 100 characters')
  .regex(/^[a-zA-Z0-9._/-]+$/, 'Default branch contains invalid characters');

export const createProjectSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Project name must be at least 2 characters long')
    .max(80, 'Project name must not exceed 80 characters'),
  slug: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    projectSlugSchema.optional(),
  ),
  description: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().trim().max(500, 'Description must not exceed 500 characters').nullable().optional(),
  ),
  defaultBranch: branchNameSchema.default('main'),
});

export const updateProjectSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Project name must be at least 2 characters long')
      .max(80, 'Project name must not exceed 80 characters')
      .optional(),
    slug: projectSlugSchema.optional(),
    description: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
      z.string().trim().max(500, 'Description must not exceed 500 characters').nullable().optional(),
    ),
    defaultBranch: branchNameSchema.optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.slug !== undefined ||
      data.description !== undefined ||
      data.defaultBranch !== undefined,
    { message: 'At least one field must be provided to update the project' },
  );

export const projectIdParamSchema = z.object({
  projectId: z.string().uuid('Invalid project ID'),
});

export const projectMemberParamsSchema = z.object({
  projectId: z.string().uuid('Invalid project ID'),
  memberUserId: z.string().uuid('Invalid member user ID'),
});

export const listProjectsQuerySchema = z.object({
  page: z.coerce.number().int().min(1, 'Page must be at least 1').default(1),
  limit: z.coerce.number().int().min(1, 'Limit must be at least 1').max(50, 'Limit must not exceed 50').default(10),
  search: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().max(80, 'Search query must not exceed 80 characters').optional(),
  ),
});

export const addProjectMemberSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email('Invalid email address')
    .max(255, 'Email must not exceed 255 characters'),
  role: projectRoleSchema.default('DEVELOPER'),
});

export const updateProjectMemberRoleSchema = z.object({
  role: projectRoleSchema,
});

export type CreateProjectInput = z.infer<typeof createProjectSchema>;
export type UpdateProjectInput = z.infer<typeof updateProjectSchema>;
export type ProjectIdParam = z.infer<typeof projectIdParamSchema>;
export type ProjectMemberParams = z.infer<typeof projectMemberParamsSchema>;
export type ListProjectsQuery = z.infer<typeof listProjectsQuerySchema>;
export type AddProjectMemberInput = z.infer<typeof addProjectMemberSchema>;
export type UpdateProjectMemberRoleInput = z.infer<typeof updateProjectMemberRoleSchema>;

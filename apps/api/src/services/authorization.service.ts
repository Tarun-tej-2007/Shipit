import type { ProjectRole } from '@shipit/shared';
import { projectRepository } from '../repositories/project.repository.js';
import { projectMemberRepository } from '../repositories/projectMember.repository.js';
import { ForbiddenError, NotFoundError } from '../utils/errors.js';

export type ProjectPermission =
  | 'project:read'
  | 'project:update'
  | 'project:delete'
  | 'project:dev_operations'
  | 'member:read'
  | 'member:manage'
  | 'member:manage_owner'
  | 'github:read'
  | 'github:manage'
  | 'deployment:read'
  | 'deployment:manage';

const ROLE_PERMISSIONS: Readonly<Record<ProjectRole, ReadonlySet<ProjectPermission>>> = {
  OWNER: new Set<ProjectPermission>([
    'project:read',
    'project:update',
    'project:delete',
    'project:dev_operations',
    'member:read',
    'member:manage',
    'member:manage_owner',
    'github:read',
    'github:manage',
    'deployment:read',
    'deployment:manage',
  ]),
  ADMIN: new Set<ProjectPermission>([
    'project:read',
    'project:update',
    'project:dev_operations',
    'member:read',
    'member:manage',
    'github:read',
    'github:manage',
    'deployment:read',
    'deployment:manage',
  ]),
  DEVELOPER: new Set<ProjectPermission>([
    'project:read',
    'project:dev_operations',
    'member:read',
    'github:read',
    'deployment:read',
  ]),
  VIEWER: new Set<ProjectPermission>([
    'project:read',
    'member:read',
    'github:read',
    'deployment:read',
  ]),
};

export interface AuthorizeProjectAccessOptions {
  readonly hideAccessDeniedAsNotFound?: boolean;
}

export interface AuthorizedProjectContext {
  projectId: string;
  membershipId: string;
  role: ProjectRole;
}

export const authorizationService = {
  hasProjectPermission(role: ProjectRole, permission: ProjectPermission): boolean {
    const allowed = ROLE_PERMISSIONS[role];
    return allowed.has(permission);
  },

  assertProjectPermission(role: ProjectRole, permission: ProjectPermission): void {
    if (!this.hasProjectPermission(role, permission)) {
      throw new ForbiddenError(
        `Role '${role}' does not have permission '${permission}'`,
        'FORBIDDEN_PROJECT_ACTION',
      );
    }
  },

  async authorizeProjectAccess(
    projectId: string,
    userId: string,
    permission: ProjectPermission,
    options: AuthorizeProjectAccessOptions = {},
  ): Promise<AuthorizedProjectContext> {
    const project = await projectRepository.findActiveById(projectId);
    if (!project) {
      throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
    }

    const membership = await projectMemberRepository.findMembership(projectId, userId);
    if (!membership) {
      if (options.hideAccessDeniedAsNotFound) {
        throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
      }
      throw new ForbiddenError(
        'You do not have access to this project',
        'PROJECT_ACCESS_DENIED',
      );
    }

    this.assertProjectPermission(membership.role, permission);

    return {
      projectId,
      membershipId: membership.id,
      role: membership.role,
    };
  },
};

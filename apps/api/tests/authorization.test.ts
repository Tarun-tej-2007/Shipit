import type { ProjectRole } from '@shipit/shared';
import { describe, expect, it } from 'vitest';
import {
  authorizationService,
  type ProjectPermission,
} from '../src/services/authorization.service.js';
import { ForbiddenError } from '../src/utils/errors.js';

const ALL_PERMISSIONS: ProjectPermission[] = [
  'project:read',
  'project:update',
  'project:delete',
  'project:dev_operations',
  'member:read',
  'member:manage',
  'member:manage_owner',
  'github:read',
  'github:manage',
];

const EXPECTED_MATRIX: Record<ProjectRole, ProjectPermission[]> = {
  OWNER: [
    'project:read',
    'project:update',
    'project:delete',
    'project:dev_operations',
    'member:read',
    'member:manage',
    'member:manage_owner',
    'github:read',
    'github:manage',
  ],
  ADMIN: [
    'project:read',
    'project:update',
    'project:dev_operations',
    'member:read',
    'member:manage',
    'github:read',
    'github:manage',
  ],
  DEVELOPER: ['project:read', 'project:dev_operations', 'member:read', 'github:read'],
  VIEWER: ['project:read', 'member:read', 'github:read'],
};

describe('authorizationService RBAC permission matrix', () => {
  for (const role of ['OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER'] as const) {
    describe(`role: ${role}`, () => {
      for (const permission of ALL_PERMISSIONS) {
        const shouldAllow = EXPECTED_MATRIX[role].includes(permission);

        it(`${shouldAllow ? 'allows' : 'denies'} ${permission}`, () => {
          expect(authorizationService.hasProjectPermission(role, permission)).toBe(shouldAllow);

          if (shouldAllow) {
            expect(() =>
              authorizationService.assertProjectPermission(role, permission),
            ).not.toThrow();
          } else {
            expect(() =>
              authorizationService.assertProjectPermission(role, permission),
            ).toThrow(ForbiddenError);
          }
        });
      }
    });
  }
});

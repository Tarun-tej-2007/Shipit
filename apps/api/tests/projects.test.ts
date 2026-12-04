import crypto from 'node:crypto';
import type {
  ApiErrorResponse,
  ApiSuccessResponse,
  ArchiveProjectResponse,
  AuthResponse,
  MessageResponse,
  PaginatedProjectsResponse,
  ProjectDetailDTO,
  ProjectMemberDTO,
} from '@shipit/shared';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/repositories/prisma.js';

interface TestUser {
  id: string;
  email: string;
  name: string;
  accessToken: string;
}

describe('Projects & RBAC API (/api/projects and /api/v1/projects)', () => {
  const app = createApp();
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];

  async function registerTestUser(prefix: string): Promise<TestUser> {
    const email = `${prefix}-${crypto.randomUUID()}@test.shipit.local`;
    const name = `User ${prefix}`;
    const res = await request(app).post('/api/v1/auth/register').send({
      name,
      email,
      password: 'ValidPassword123',
    });

    expect(res.status).toBe(201);
    const body = res.body as ApiSuccessResponse<AuthResponse>;
    createdUserIds.push(body.data.user.id);

    return {
      id: body.data.user.id,
      email: body.data.user.email,
      name: body.data.user.name,
      accessToken: body.data.accessToken,
    };
  }

  async function createTestProject(
    owner: TestUser,
    overrides: Partial<{
      name: string;
      slug: string;
      description: string | null;
      defaultBranch: string;
    }> = {},
  ): Promise<ProjectDetailDTO> {
    const suffix = crypto.randomBytes(4).toString('hex');
    const res = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        name: overrides.name ?? `Project ${suffix}`,
        slug: overrides.slug,
        description: overrides.description ?? 'Test project description',
        defaultBranch: overrides.defaultBranch ?? 'main',
      });

    expect(res.status).toBe(201);
    const body = res.body as ApiSuccessResponse<ProjectDetailDTO>;
    createdProjectIds.push(body.data.id);
    return body.data;
  }

  afterAll(async () => {
    if (createdProjectIds.length > 0) {
      await prisma.project.deleteMany({
        where: { id: { in: createdProjectIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
  });

  describe('Authentication & Input Validation', () => {
    it('rejects unauthenticated requests across all project endpoints', async () => {
      const randomId = crypto.randomUUID();

      const responses = await Promise.all([
        request(app).post('/api/projects').send({ name: 'Unauth Project' }),
        request(app).get('/api/projects'),
        request(app).get(`/api/projects/${randomId}`),
        request(app).patch(`/api/projects/${randomId}`).send({ name: 'Updated' }),
        request(app).delete(`/api/projects/${randomId}`),
        request(app).get(`/api/projects/${randomId}/members`),
        request(app)
          .post(`/api/projects/${randomId}/members`)
          .send({ email: 'someone@shipit.local', role: 'VIEWER' }),
      ]);

      for (const res of responses) {
        expect(res.status).toBe(401);
        expect((res.body as ApiErrorResponse).error.code).toBe('MISSING_AUTH_HEADER');
      }
    });

    it('rejects invalid project payloads and invalid UUID route params with 400', async () => {
      const user = await registerTestUser('validation');

      const badCreate = await request(app)
        .post('/api/projects')
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({
          name: 'A',
          slug: 'INVALID SLUG!',
        });
      expect(badCreate.status).toBe(400);
      expect((badCreate.body as ApiErrorResponse).error.code).toBe('VALIDATION_ERROR');

      const badParam = await request(app)
        .get('/api/projects/not-a-uuid')
        .set('Authorization', `Bearer ${user.accessToken}`);
      expect(badParam.status).toBe(400);
      expect((badParam.body as ApiErrorResponse).error.code).toBe('VALIDATION_ERROR');

      const project = await createTestProject(user);
      const emptyPatch = await request(app)
        .patch(`/api/projects/${project.id}`)
        .set('Authorization', `Bearer ${user.accessToken}`)
        .send({});
      expect(emptyPatch.status).toBe(400);
      expect((emptyPatch.body as ApiErrorResponse).error.code).toBe('VALIDATION_ERROR');
    });

    it('returns 404 PROJECT_NOT_FOUND for nonexistent project IDs', async () => {
      const user = await registerTestUser('nonexistent');
      const missingId = crypto.randomUUID();

      const res = await request(app)
        .get(`/api/projects/${missingId}`)
        .set('Authorization', `Bearer ${user.accessToken}`);

      expect(res.status).toBe(404);
      expect((res.body as ApiErrorResponse).error.code).toBe('PROJECT_NOT_FOUND');
    });
  });

  describe('Project Creation & Transaction Consistency', () => {
    it('creates a project with automatic OWNER membership and works on both /api/projects and /api/v1/projects', async () => {
      const owner = await registerTestUser('owner-create');
      const slug = `shipit-core-${crypto.randomBytes(3).toString('hex')}`;

      const createRes = await request(app)
        .post('/api/projects')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          name: 'ShipIt Core',
          slug,
          description: 'Core platform API',
          defaultBranch: 'main',
        });

      expect(createRes.status).toBe(201);
      const created = (createRes.body as ApiSuccessResponse<ProjectDetailDTO>).data;
      createdProjectIds.push(created.id);

      expect(created.name).toBe('ShipIt Core');
      expect(created.slug).toBe(slug);
      expect(created.ownerId).toBe(owner.id);
      expect(created.currentUserRole).toBe('OWNER');
      expect(created.members).toHaveLength(1);
      expect(created.members[0]?.userId).toBe(owner.id);
      expect(created.members[0]?.role).toBe('OWNER');

      // Verify persisted ownership & membership in PostgreSQL
      const dbMembers = await prisma.projectMember.findMany({
        where: { projectId: created.id },
      });
      expect(dbMembers).toHaveLength(1);
      expect(dbMembers[0]?.userId).toBe(owner.id);
      expect(dbMembers[0]?.role).toBe('OWNER');

      // Verify /api/v1/projects returns the identical project
      const v1GetRes = await request(app)
        .get(`/api/v1/projects/${created.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(v1GetRes.status).toBe(200);
      expect((v1GetRes.body as ApiSuccessResponse<ProjectDetailDTO>).data.id).toBe(created.id);
    });

    it('rejects duplicate explicit slug with 409 PROJECT_SLUG_CONFLICT', async () => {
      const owner = await registerTestUser('slug-dup');
      const slug = `unique-slug-${crypto.randomBytes(3).toString('hex')}`;

      await createTestProject(owner, { name: 'First App', slug });

      const dupRes = await request(app)
        .post('/api/projects')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ name: 'Second App', slug });

      expect(dupRes.status).toBe(409);
      expect((dupRes.body as ApiErrorResponse).error.code).toBe('PROJECT_SLUG_CONFLICT');
    });

    it('rolls back project creation if owner membership insertion fails inside transaction', async () => {
      const owner = await registerTestUser('tx-rollback');
      const slug = `tx-rollback-${crypto.randomBytes(3).toString('hex')}`;
      const nonExistentUserId = crypto.randomUUID();

      await expect(
        prisma.$transaction(async (tx) => {
          const project = await tx.project.create({
            data: {
              name: 'Rollback Test',
              slug,
              description: null,
              defaultBranch: 'main',
              ownerId: owner.id,
            },
          });

          // Trigger a real PostgreSQL foreign-key violation on membership creation
          await tx.projectMember.create({
            data: {
              projectId: project.id,
              userId: nonExistentUserId,
              role: 'OWNER',
            },
          });
        }),
      ).rejects.toThrow();

      const persisted = await prisma.project.findUnique({ where: { slug } });
      expect(persisted).toBeNull();
    });
  });

  describe('Listing, Pagination, Search, Update, and Archive', () => {
    it('lists only accessible projects with pagination and name search', async () => {
      const alice = await registerTestUser('alice-list');
      const bob = await registerTestUser('bob-list');

      const alpha = await createTestProject(alice, { name: 'Alpha Gateway' });
      const beta = await createTestProject(alice, { name: 'Beta Worker' });
      const gamma = await createTestProject(alice, { name: 'Alpha Billing' });
      await createTestProject(bob, { name: 'Bob Secret Project' });

      const page1 = await request(app)
        .get('/api/projects?page=1&limit=2')
        .set('Authorization', `Bearer ${alice.accessToken}`);

      expect(page1.status).toBe(200);
      const page1Data = (page1.body as ApiSuccessResponse<PaginatedProjectsResponse>).data;
      expect(page1Data.items).toHaveLength(2);
      expect(page1Data.pagination.total).toBe(3);
      expect(page1Data.pagination.totalPages).toBe(2);
      expect(page1Data.pagination.hasNextPage).toBe(true);
      expect(page1Data.pagination.hasPreviousPage).toBe(false);

      const page2 = await request(app)
        .get('/api/projects?page=2&limit=2')
        .set('Authorization', `Bearer ${alice.accessToken}`);
      const page2Data = (page2.body as ApiSuccessResponse<PaginatedProjectsResponse>).data;
      expect(page2Data.items).toHaveLength(1);
      expect(page2Data.pagination.hasNextPage).toBe(false);
      expect(page2Data.pagination.hasPreviousPage).toBe(true);

      const listedIds = [...page1Data.items, ...page2Data.items].map((p) => p.id);
      expect(listedIds).toEqual(expect.arrayContaining([alpha.id, beta.id, gamma.id]));

      // Search by name (case-insensitive)
      const searchRes = await request(app)
        .get('/api/projects?search=alpha')
        .set('Authorization', `Bearer ${alice.accessToken}`);
      const searchData = (searchRes.body as ApiSuccessResponse<PaginatedProjectsResponse>).data;
      expect(searchData.pagination.total).toBe(2);
      expect(searchData.items.every((p) => p.name.toLowerCase().includes('alpha'))).toBe(true);
    });

    it('updates project details and archives project while preserving DB record', async () => {
      const owner = await registerTestUser('crud-owner');
      const project = await createTestProject(owner, { name: 'Initial Name' });

      const patchRes = await request(app)
        .patch(`/api/projects/${project.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          name: 'Renamed Project',
          description: 'Updated description',
          defaultBranch: 'develop',
        });

      expect(patchRes.status).toBe(200);
      const updated = (patchRes.body as ApiSuccessResponse<ProjectDetailDTO>).data;
      expect(updated.name).toBe('Renamed Project');
      expect(updated.description).toBe('Updated description');
      expect(updated.defaultBranch).toBe('develop');

      const archiveRes = await request(app)
        .delete(`/api/projects/${project.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      expect(archiveRes.status).toBe(200);
      const archivedBody = (archiveRes.body as ApiSuccessResponse<ArchiveProjectResponse>).data;
      expect(archivedBody.id).toBe(project.id);
      expect(archivedBody.archivedAt).toBeTruthy();

      // Archived project is hidden from active listing and detail endpoints
      const getAfterArchive = await request(app)
        .get(`/api/projects/${project.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(getAfterArchive.status).toBe(404);

      const listAfterArchive = await request(app)
        .get('/api/projects')
        .set('Authorization', `Bearer ${owner.accessToken}`);
      const items = (listAfterArchive.body as ApiSuccessResponse<PaginatedProjectsResponse>).data
        .items;
      expect(items.find((p) => p.id === project.id)).toBeUndefined();

      // Database record & owner membership remain intact for audit/referential integrity
      const dbProject = await prisma.project.findUnique({
        where: { id: project.id },
        include: { members: true },
      });
      expect(dbProject).not.toBeNull();
      expect(dbProject?.archivedAt).not.toBeNull();
      expect(dbProject?.members).toHaveLength(1);
    });
  });

  describe('RBAC Enforcement & Cross-Project Isolation', () => {
    it('prevents non-members from reading, updating, archiving, or managing members of another user project', async () => {
      const owner = await registerTestUser('iso-owner');
      const outsider = await registerTestUser('iso-outsider');
      const project = await createTestProject(owner, { name: 'Isolated Project' });

      const getRes = await request(app)
        .get(`/api/projects/${project.id}`)
        .set('Authorization', `Bearer ${outsider.accessToken}`);
      expect(getRes.status).toBe(403);
      expect((getRes.body as ApiErrorResponse).error.code).toBe('PROJECT_ACCESS_DENIED');

      const patchRes = await request(app)
        .patch(`/api/projects/${project.id}`)
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .send({ name: 'Hijacked' });
      expect(patchRes.status).toBe(403);

      const deleteRes = await request(app)
        .delete(`/api/projects/${project.id}`)
        .set('Authorization', `Bearer ${outsider.accessToken}`);
      expect(deleteRes.status).toBe(403);

      const membersRes = await request(app)
        .get(`/api/projects/${project.id}/members`)
        .set('Authorization', `Bearer ${outsider.accessToken}`);
      expect(membersRes.status).toBe(403);

      const addMemberRes = await request(app)
        .post(`/api/projects/${project.id}/members`)
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .send({ email: outsider.email, role: 'OWNER' });
      expect(addMemberRes.status).toBe(403);
    });

    it('enforces OWNER, ADMIN, DEVELOPER, and VIEWER permissions across project & member endpoints', async () => {
      const owner = await registerTestUser('rbac-owner');
      const admin = await registerTestUser('rbac-admin');
      const developer = await registerTestUser('rbac-dev');
      const viewer = await registerTestUser('rbac-viewer');
      const extraUser = await registerTestUser('rbac-extra');

      const project = await createTestProject(owner, { name: 'RBAC Matrix Project' });

      // OWNER adds ADMIN, DEVELOPER, VIEWER
      for (const [member, role] of [
        [admin, 'ADMIN'],
        [developer, 'DEVELOPER'],
        [viewer, 'VIEWER'],
      ] as const) {
        const addRes = await request(app)
          .post(`/api/projects/${project.id}/members`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ email: member.email, role });
        expect(addRes.status).toBe(201);
        expect((addRes.body as ApiSuccessResponse<ProjectMemberDTO>).data.role).toBe(role);
      }

      // VIEWER: can read project & members, cannot update, archive, or manage members
      expect(
        (
          await request(app)
            .get(`/api/projects/${project.id}`)
            .set('Authorization', `Bearer ${viewer.accessToken}`)
        ).status,
      ).toBe(200);
      expect(
        (
          await request(app)
            .get(`/api/projects/${project.id}/members`)
            .set('Authorization', `Bearer ${viewer.accessToken}`)
        ).status,
      ).toBe(200);
      expect(
        (
          await request(app)
            .patch(`/api/projects/${project.id}`)
            .set('Authorization', `Bearer ${viewer.accessToken}`)
            .send({ name: 'Viewer Edit' })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .delete(`/api/projects/${project.id}`)
            .set('Authorization', `Bearer ${viewer.accessToken}`)
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .post(`/api/projects/${project.id}/members`)
            .set('Authorization', `Bearer ${viewer.accessToken}`)
            .send({ email: extraUser.email, role: 'VIEWER' })
        ).status,
      ).toBe(403);

      // DEVELOPER: can read project & members, cannot update project settings, archive, or manage members
      expect(
        (
          await request(app)
            .get(`/api/projects/${project.id}`)
            .set('Authorization', `Bearer ${developer.accessToken}`)
        ).status,
      ).toBe(200);
      expect(
        (
          await request(app)
            .patch(`/api/projects/${project.id}`)
            .set('Authorization', `Bearer ${developer.accessToken}`)
            .send({ name: 'Dev Edit' })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .delete(`/api/projects/${project.id}`)
            .set('Authorization', `Bearer ${developer.accessToken}`)
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .patch(`/api/projects/${project.id}/members/${viewer.id}`)
            .set('Authorization', `Bearer ${developer.accessToken}`)
            .send({ role: 'ADMIN' })
        ).status,
      ).toBe(403);

      // ADMIN: can update project, add non-owner members, change non-owner roles, remove non-owner members
      const adminUpdate = await request(app)
        .patch(`/api/projects/${project.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ description: 'Updated by admin' });
      expect(adminUpdate.status).toBe(200);

      const adminAddViewer = await request(app)
        .post(`/api/projects/${project.id}/members`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ email: extraUser.email, role: 'VIEWER' });
      expect(adminAddViewer.status).toBe(201);

      const adminPromoteToDev = await request(app)
        .patch(`/api/projects/${project.id}/members/${extraUser.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ role: 'DEVELOPER' });
      expect(adminPromoteToDev.status).toBe(200);

      // ADMIN: forbidden from archiving project, adding OWNER, promoting to OWNER, modifying OWNER, or removing OWNER
      const adminArchive = await request(app)
        .delete(`/api/projects/${project.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(adminArchive.status).toBe(403);

      const adminPromoteToOwner = await request(app)
        .patch(`/api/projects/${project.id}/members/${extraUser.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ role: 'OWNER' });
      expect(adminPromoteToOwner.status).toBe(403);
      expect((adminPromoteToOwner.body as ApiErrorResponse).error.code).toBe(
        'FORBIDDEN_ROLE_ESCALATION',
      );

      const adminDemoteOwner = await request(app)
        .patch(`/api/projects/${project.id}/members/${owner.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ role: 'VIEWER' });
      expect(adminDemoteOwner.status).toBe(403);
      expect((adminDemoteOwner.body as ApiErrorResponse).error.code).toBe(
        'FORBIDDEN_OWNER_MODIFICATION',
      );

      const adminRemoveOwner = await request(app)
        .delete(`/api/projects/${project.id}/members/${owner.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(adminRemoveOwner.status).toBe(403);

      // ADMIN can remove non-owner
      const adminRemoveExtra = await request(app)
        .delete(`/api/projects/${project.id}/members/${extraUser.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(adminRemoveExtra.status).toBe(200);
      expect((adminRemoveExtra.body as ApiSuccessResponse<MessageResponse>).data.message).toBe(
        'Member removed from project',
      );
    });

    it('protects the last OWNER from demotion or removal while allowing multi-owner handoff', async () => {
      const owner1 = await registerTestUser('last-owner-1');
      const owner2 = await registerTestUser('last-owner-2');
      const project = await createTestProject(owner1, { name: 'Last Owner Guard' });

      // Cannot demote sole owner
      const demoteSoleRes = await request(app)
        .patch(`/api/projects/${project.id}/members/${owner1.id}`)
        .set('Authorization', `Bearer ${owner1.accessToken}`)
        .send({ role: 'ADMIN' });
      expect(demoteSoleRes.status).toBe(409);
      expect((demoteSoleRes.body as ApiErrorResponse).error.code).toBe('LAST_OWNER_PROTECTED');

      // Cannot remove sole owner
      const removeSoleRes = await request(app)
        .delete(`/api/projects/${project.id}/members/${owner1.id}`)
        .set('Authorization', `Bearer ${owner1.accessToken}`);
      expect(removeSoleRes.status).toBe(409);
      expect((removeSoleRes.body as ApiErrorResponse).error.code).toBe('LAST_OWNER_PROTECTED');

      // Add a second OWNER
      const addSecondOwner = await request(app)
        .post(`/api/projects/${project.id}/members`)
        .set('Authorization', `Bearer ${owner1.accessToken}`)
        .send({ email: owner2.email, role: 'OWNER' });
      expect(addSecondOwner.status).toBe(201);

      // Now owner1 can be demoted to ADMIN and Project.ownerId transfers cleanly to owner2
      const demoteOwner1 = await request(app)
        .patch(`/api/projects/${project.id}/members/${owner1.id}`)
        .set('Authorization', `Bearer ${owner1.accessToken}`)
        .send({ role: 'ADMIN' });
      expect(demoteOwner1.status).toBe(200);

      const updatedProject = await prisma.project.findUniqueOrThrow({
        where: { id: project.id },
      });
      expect(updatedProject.ownerId).toBe(owner2.id);

      // Now owner2 is the last OWNER and cannot be removed
      const removeOwner2 = await request(app)
        .delete(`/api/projects/${project.id}/members/${owner2.id}`)
        .set('Authorization', `Bearer ${owner2.accessToken}`);
      expect(removeOwner2.status).toBe(409);
      expect((removeOwner2.body as ApiErrorResponse).error.code).toBe('LAST_OWNER_PROTECTED');
    });
  });
});

import crypto from 'node:crypto';
import type {
  ApiErrorResponse,
  ApiSuccessResponse,
  AuthResponse,
  ProjectDetailDTO,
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

describe('Phase 2.1 Security & Concurrency Audit', () => {
  const app = createApp();
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];

  async function registerUser(prefix: string): Promise<TestUser> {
    const email = `${prefix}-${crypto.randomUUID()}@audit.shipit.local`;
    const res = await request(app).post('/api/v1/auth/register').send({
      name: `Audit ${prefix}`,
      email,
      password: 'AuditPassword123',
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

  async function createProject(owner: TestUser, name: string): Promise<ProjectDetailDTO> {
    const res = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ name });
    expect(res.status).toBe(201);
    const project = (res.body as ApiSuccessResponse<ProjectDetailDTO>).data;
    createdProjectIds.push(project.id);
    return project;
  }

  async function assertOwnershipInvariants(projectId: string): Promise<void> {
    const dbProject = await prisma.project.findUniqueOrThrow({
      where: { id: projectId },
      include: { members: true },
    });

    const owners = dbProject.members.filter((m) => m.role === 'OWNER');
    expect(owners.length).toBeGreaterThanOrEqual(1);

    const primaryOwnerMembership = owners.find((m) => m.userId === dbProject.ownerId);
    expect(primaryOwnerMembership).toBeDefined();
  }

  afterAll(async () => {
    if (createdProjectIds.length > 0) {
      await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  describe('1. Concurrent Ownership Protection & Invariants', () => {
    it('prevents simultaneous self-demotion of both OWNERs and preserves a valid ownerId', async () => {
      const owner1 = await registerUser('conc-demote-1');
      const owner2 = await registerUser('conc-demote-2');
      const project = await createProject(owner1, 'Concurrent Demote Guard');

      const addOwner2 = await request(app)
        .post(`/api/projects/${project.id}/members`)
        .set('Authorization', `Bearer ${owner1.accessToken}`)
        .send({ email: owner2.email, role: 'OWNER' });
      expect(addOwner2.status).toBe(201);

      const [res1, res2] = await Promise.all([
        request(app)
          .patch(`/api/projects/${project.id}/members/${owner1.id}`)
          .set('Authorization', `Bearer ${owner1.accessToken}`)
          .send({ role: 'ADMIN' }),
        request(app)
          .patch(`/api/projects/${project.id}/members/${owner2.id}`)
          .set('Authorization', `Bearer ${owner2.accessToken}`)
          .send({ role: 'ADMIN' }),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);

      const rejected = res1.status === 409 ? res1 : res2;
      expect((rejected.body as ApiErrorResponse).error.code).toBe('LAST_OWNER_PROTECTED');

      await assertOwnershipInvariants(project.id);
    });

    it('prevents simultaneous cross-demotion of both OWNERs when actor is demoted mid-flight', async () => {
      const owner1 = await registerUser('conc-cross-1');
      const owner2 = await registerUser('conc-cross-2');
      const project = await createProject(owner1, 'Concurrent Cross Demote Guard');

      const addOwner2 = await request(app)
        .post(`/api/projects/${project.id}/members`)
        .set('Authorization', `Bearer ${owner1.accessToken}`)
        .send({ email: owner2.email, role: 'OWNER' });
      expect(addOwner2.status).toBe(201);

      const [res1, res2] = await Promise.all([
        request(app)
          .patch(`/api/projects/${project.id}/members/${owner1.id}`)
          .set('Authorization', `Bearer ${owner2.accessToken}`)
          .send({ role: 'ADMIN' }),
        request(app)
          .patch(`/api/projects/${project.id}/members/${owner2.id}`)
          .set('Authorization', `Bearer ${owner1.accessToken}`)
          .send({ role: 'ADMIN' }),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 403]);

      const rejected = res1.status === 403 ? res1 : res2;
      expect((rejected.body as ApiErrorResponse).error.code).toBe('FORBIDDEN_OWNER_MODIFICATION');

      await assertOwnershipInvariants(project.id);
    });

    it('prevents simultaneous self-removal of both OWNERs and preserves a valid ownerId', async () => {
      const owner1 = await registerUser('conc-remove-1');
      const owner2 = await registerUser('conc-remove-2');
      const project = await createProject(owner1, 'Concurrent Remove Guard');

      const addOwner2 = await request(app)
        .post(`/api/projects/${project.id}/members`)
        .set('Authorization', `Bearer ${owner1.accessToken}`)
        .send({ email: owner2.email, role: 'OWNER' });
      expect(addOwner2.status).toBe(201);

      const [res1, res2] = await Promise.all([
        request(app)
          .delete(`/api/projects/${project.id}/members/${owner1.id}`)
          .set('Authorization', `Bearer ${owner1.accessToken}`),
        request(app)
          .delete(`/api/projects/${project.id}/members/${owner2.id}`)
          .set('Authorization', `Bearer ${owner2.accessToken}`),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);

      const rejected = res1.status === 409 ? res1 : res2;
      expect((rejected.body as ApiErrorResponse).error.code).toBe('LAST_OWNER_PROTECTED');

      await assertOwnershipInvariants(project.id);
    });

    it('prevents simultaneous demote + remove from leaving 0 owners or stale ownerId', async () => {
      const owner1 = await registerUser('conc-mix-1');
      const owner2 = await registerUser('conc-mix-2');
      const project = await createProject(owner1, 'Concurrent Mix Guard');

      const addOwner2 = await request(app)
        .post(`/api/projects/${project.id}/members`)
        .set('Authorization', `Bearer ${owner1.accessToken}`)
        .send({ email: owner2.email, role: 'OWNER' });
      expect(addOwner2.status).toBe(201);

      const [demoteRes, removeRes] = await Promise.all([
        request(app)
          .patch(`/api/projects/${project.id}/members/${owner1.id}`)
          .set('Authorization', `Bearer ${owner1.accessToken}`)
          .send({ role: 'VIEWER' }),
        request(app)
          .delete(`/api/projects/${project.id}/members/${owner2.id}`)
          .set('Authorization', `Bearer ${owner2.accessToken}`),
      ]);

      const statuses = [demoteRes.status, removeRes.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);

      await assertOwnershipInvariants(project.id);
    });

    it('handles concurrent duplicate member additions atomically with clean 409 conflict', async () => {
      const owner = await registerUser('conc-add-owner');
      const teammate = await registerUser('conc-add-mate');
      const project = await createProject(owner, 'Concurrent Add Member');

      const [res1, res2] = await Promise.all([
        request(app)
          .post(`/api/projects/${project.id}/members`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ email: teammate.email, role: 'DEVELOPER' }),
        request(app)
          .post(`/api/projects/${project.id}/members`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ email: teammate.email, role: 'DEVELOPER' }),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 409]);

      const dbMembers = await prisma.projectMember.findMany({
        where: { projectId: project.id, userId: teammate.id },
      });
      expect(dbMembers).toHaveLength(1);
    });
  });

  describe('2. RBAC Privilege Escalation & Spoofing Protection', () => {
    it('blocks ADMIN self-promotion to OWNER and blocks request-body identity/role spoofing', async () => {
      const owner = await registerUser('spoof-owner');
      const admin = await registerUser('spoof-admin');
      const viewer = await registerUser('spoof-viewer');

      // Attempt to spoof ownerId/role on project creation
      const spoofCreateRes = await request(app)
        .post('/api/projects')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          name: 'Spoof Guard Project',
          ownerId: viewer.id,
          userId: viewer.id,
          role: 'VIEWER',
        });
      expect(spoofCreateRes.status).toBe(201);
      const project = (spoofCreateRes.body as ApiSuccessResponse<ProjectDetailDTO>).data;
      createdProjectIds.push(project.id);

      expect(project.ownerId).toBe(owner.id);
      expect(project.currentUserRole).toBe('OWNER');

      await request(app)
        .post(`/api/projects/${project.id}/members`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ email: admin.email, role: 'ADMIN' });

      await request(app)
        .post(`/api/projects/${project.id}/members`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ email: viewer.email, role: 'VIEWER' });

      // ADMIN cannot promote themselves to OWNER
      const selfPromoteRes = await request(app)
        .patch(`/api/projects/${project.id}/members/${admin.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ role: 'OWNER', actorRole: 'OWNER' });
      expect(selfPromoteRes.status).toBe(403);
      expect((selfPromoteRes.body as ApiErrorResponse).error.code).toBe(
        'FORBIDDEN_ROLE_ESCALATION',
      );

      // ADMIN cannot hijack ownerId or archivedAt via PATCH /api/projects/:projectId
      const spoofPatchRes = await request(app)
        .patch(`/api/projects/${project.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({
          name: 'Legit Rename',
          ownerId: admin.id,
          archivedAt: new Date().toISOString(),
        });
      expect(spoofPatchRes.status).toBe(200);
      const patched = (spoofPatchRes.body as ApiSuccessResponse<ProjectDetailDTO>).data;
      expect(patched.ownerId).toBe(owner.id);

      const dbProject = await prisma.project.findUniqueOrThrow({ where: { id: project.id } });
      expect(dbProject.ownerId).toBe(owner.id);
      expect(dbProject.archivedAt).toBeNull();

      // VIEWER cannot bypass RBAC via spoofed body fields
      const viewerSpoofRes = await request(app)
        .post(`/api/projects/${project.id}/members`)
        .set('Authorization', `Bearer ${viewer.accessToken}`)
        .send({
          email: viewer.email,
          role: 'OWNER',
          actorRole: 'OWNER',
          userId: owner.id,
        });
      expect(viewerSpoofRes.status).toBe(403);
      expect((viewerSpoofRes.body as ApiErrorResponse).error.code).toBe(
        'FORBIDDEN_PROJECT_ACTION',
      );
    });
  });

  describe('3. Archived Project Protection', () => {
    it('blocks all project and member endpoints after archival with 404 PROJECT_NOT_FOUND', async () => {
      const owner = await registerUser('arch-owner');
      const teammate = await registerUser('arch-mate');
      const extraUser = await registerUser('arch-extra');
      const project = await createProject(owner, 'Archived Access Guard');

      await request(app)
        .post(`/api/projects/${project.id}/members`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ email: teammate.email, role: 'ADMIN' });

      const archiveRes = await request(app)
        .delete(`/api/projects/${project.id}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(archiveRes.status).toBe(200);

      const checks = await Promise.all([
        request(app)
          .get(`/api/projects/${project.id}`)
          .set('Authorization', `Bearer ${owner.accessToken}`),
        request(app)
          .patch(`/api/projects/${project.id}`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ name: 'Should Fail' }),
        request(app)
          .delete(`/api/projects/${project.id}`)
          .set('Authorization', `Bearer ${owner.accessToken}`),
        request(app)
          .get(`/api/projects/${project.id}/members`)
          .set('Authorization', `Bearer ${owner.accessToken}`),
        request(app)
          .post(`/api/projects/${project.id}/members`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ email: extraUser.email, role: 'VIEWER' }),
        request(app)
          .patch(`/api/projects/${project.id}/members/${teammate.id}`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ role: 'VIEWER' }),
        request(app)
          .delete(`/api/projects/${project.id}/members/${teammate.id}`)
          .set('Authorization', `Bearer ${owner.accessToken}`),
      ]);

      for (const res of checks) {
        expect(res.status).toBe(404);
        expect((res.body as ApiErrorResponse).error.code).toBe('PROJECT_NOT_FOUND');
      }
    });
  });
});

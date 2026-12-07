import crypto from 'node:crypto';
import {
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type AuthResponse,
  type ProjectDetailDTO,
  type ProjectGitHubConnectionDTO,
  projectGitHubConnectionDtoSchema,
  type ProjectRole,
} from '@shipit/shared';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { gitHubInstallationRepository } from '../src/repositories/githubInstallation.repository.js';
import { prisma } from '../src/repositories/prisma.js';

function createUniqueBigIntId(): bigint {
  const base = 9007199254740993n;
  const offset = BigInt(crypto.randomInt(10, 1_000_000_000));
  return base + offset;
}

describe('Phase 2.2.3.4 — Project-to-GitHub Installation Linking', () => {
  const app = createApp();
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdInstallationIds: bigint[] = [];

  async function registerUser(prefix: string) {
    const email = `${prefix}-${crypto.randomUUID()}@projgh.shipit.local`;
    const res = await request(app).post('/api/v1/auth/register').send({
      name: `ProjGH ${prefix}`,
      email,
      password: 'LinkTestPassword123',
    });
    expect(res.status).toBe(201);
    const body = res.body as ApiSuccessResponse<AuthResponse>;
    createdUserIds.push(body.data.user.id);
    return {
      id: body.data.user.id,
      email: body.data.user.email,
      accessToken: body.data.accessToken,
    };
  }

  async function createProject(ownerToken: string, name: string) {
    const res = await request(app)
      .post('/api/v1/projects')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name });
    expect(res.status).toBe(201);
    const project = (res.body as ApiSuccessResponse<ProjectDetailDTO>).data;
    createdProjectIds.push(project.id);
    return project;
  }

  async function addProjectMember(
    ownerToken: string,
    projectId: string,
    email: string,
    role: Exclude<ProjectRole, 'OWNER'>,
  ) {
    const res = await request(app)
      .post(`/api/v1/projects/${projectId}/members`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email, role });
    expect(res.status).toBe(201);
  }

  async function seedInstallation(params: {
    userId: string;
    githubInstallationId?: bigint;
    accountLogin?: string;
    suspendedAt?: Date | null;
    status?: 'ACTIVE' | 'SUSPENDED' | 'DISCONNECTED' | 'UNINSTALLED';
    disconnectedAt?: Date | null;
    uninstalledAt?: Date | null;
  }) {
    const githubInstallationId = params.githubInstallationId ?? createUniqueBigIntId();
    const accountId = createUniqueBigIntId();
    const connectedGithubUserId = createUniqueBigIntId();
    createdInstallationIds.push(githubInstallationId);

    const record = await gitHubInstallationRepository.upsertVerifiedInstallation({
      githubInstallationId,
      appId: 556677n,
      accountId,
      accountLogin: params.accountLogin ?? `link-org-${githubInstallationId.toString()}`,
      accountType: 'ORGANIZATION',
      targetType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      connectedByUserId: params.userId,
      connectedGithubUserId,
      connectedGithubLogin: 'link-owner-gh',
      suspendedAt: params.suspendedAt ?? null,
    });

    if (params.status && params.status !== record.status) {
      return gitHubInstallationRepository.updateLifecycle(record.id, {
        status: params.status,
        suspendedAt: params.suspendedAt,
        disconnectedAt: params.disconnectedAt,
        uninstalledAt: params.uninstalledAt,
      });
    }

    return record;
  }

  afterAll(async () => {
    if (createdProjectIds.length > 0) {
      await prisma.project.deleteMany({ where: { id: { in: createdProjectIds } } });
    }
    if (createdInstallationIds.length > 0) {
      await prisma.gitHubInstallation.deleteMany({
        where: { githubInstallationId: { in: createdInstallationIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.gitHubInstallation.deleteMany({
        where: { connectedByUserId: { in: createdUserIds } },
      });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  describe('Authentication & Route Compatibility', () => {
    it('rejects unauthenticated requests on GET, PUT, and DELETE with 401', async () => {
      const fakeProjectId = crypto.randomUUID();
      const instId = createUniqueBigIntId().toString();

      const getRes = await request(app).get(`/api/v1/projects/${fakeProjectId}/github`);
      expect(getRes.status).toBe(401);

      const putRes = await request(app)
        .put(`/api/v1/projects/${fakeProjectId}/github/installation`)
        .send({ installationId: instId });
      expect(putRes.status).toBe(401);

      const delRes = await request(app).delete(
        `/api/v1/projects/${fakeProjectId}/github/installation`,
      );
      expect(delRes.status).toBe(401);
    });

    it('supports both /api/v1/projects and /api/projects compatibility routes', async () => {
      const owner = await registerUser('link-alias-owner');
      const project = await createProject(owner.accessToken, 'Alias Compat Project');
      const inst = await seedInstallation({ userId: owner.id });

      const putAlias = await request(app)
        .put(`/api/projects/${project.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ installationId: inst.githubInstallationId.toString() });
      expect(putAlias.status).toBe(200);
      expect((putAlias.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data.connected).toBe(
        true,
      );

      const getV1 = await request(app)
        .get(`/api/v1/projects/${project.id}/github`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(getV1.status).toBe(200);
      expect(
        (getV1.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data.installation
          ?.githubInstallationId,
      ).toBe(inst.githubInstallationId.toString());
    });
  });

  describe('Read Linked Installation & RBAC Access', () => {
    it('returns empty connection for unlinked project and allows OWNER, ADMIN, DEVELOPER, VIEWER reads while hiding non-members with 404', async () => {
      const owner = await registerUser('read-owner');
      const admin = await registerUser('read-admin');
      const dev = await registerUser('read-dev');
      const viewer = await registerUser('read-viewer');
      const outsider = await registerUser('read-outsider');

      const project = await createProject(owner.accessToken, 'Read RBAC Project');
      await addProjectMember(owner.accessToken, project.id, admin.email, 'ADMIN');
      await addProjectMember(owner.accessToken, project.id, dev.email, 'DEVELOPER');
      await addProjectMember(owner.accessToken, project.id, viewer.email, 'VIEWER');

      // 1. Unlinked project returns connected: false
      const emptyRes = await request(app)
        .get(`/api/v1/projects/${project.id}/github`)
        .set('Authorization', `Bearer ${viewer.accessToken}`);
      expect(emptyRes.status).toBe(200);
      const emptyData = (emptyRes.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data;
      expect(() => projectGitHubConnectionDtoSchema.parse(emptyData)).not.toThrow();
      expect(emptyData).toEqual({
        projectId: project.id,
        connected: false,
        installation: null,
        linkedByUserId: null,
        linkedAt: null,
      });

      // 2. Link an installation and verify all 4 roles can read without mutating installation state
      const largeId = 9223372036854775807n; // signed 64-bit max
      const inst = await seedInstallation({
        userId: owner.id,
        githubInstallationId: largeId,
      });

      const linkRes = await request(app)
        .put(`/api/v1/projects/${project.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ installationId: largeId.toString() });
      expect(linkRes.status).toBe(200);

      for (const member of [owner, admin, dev, viewer]) {
        const readRes = await request(app)
          .get(`/api/v1/projects/${project.id}/github`)
          .set('Authorization', `Bearer ${member.accessToken}`);
        expect(readRes.status).toBe(200);
        const readData = (readRes.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data;
        expect(() => projectGitHubConnectionDtoSchema.parse(readData)).not.toThrow();
        expect(readData.connected).toBe(true);
        expect(readData.installation?.githubInstallationId).toBe(largeId.toString());
        expect(readData.linkedByUserId).toBe(owner.id);
      }

      // 3. Non-member & nonexistent project both return consistent 404 PROJECT_NOT_FOUND
      const outsiderRes = await request(app)
        .get(`/api/v1/projects/${project.id}/github`)
        .set('Authorization', `Bearer ${outsider.accessToken}`);
      const missingRes = await request(app)
        .get(`/api/v1/projects/${crypto.randomUUID()}/github`)
        .set('Authorization', `Bearer ${outsider.accessToken}`);

      expect(outsiderRes.status).toBe(404);
      expect(missingRes.status).toBe(404);
      expect((outsiderRes.body as ApiErrorResponse).error.code).toBe('PROJECT_NOT_FOUND');
      expect((missingRes.body as ApiErrorResponse).error.code).toBe('PROJECT_NOT_FOUND');

      // 4. Verify reads did not mutate installation lifecycle state
      const dbInst = await gitHubInstallationRepository.findById(inst.id);
      expect(dbInst?.status).toBe('ACTIVE');
      expect(dbInst?.disconnectedAt).toBeNull();
      expect(dbInst?.suspendedAt).toBeNull();
    });
  });

  describe('Link Installation: RBAC, Ownership, Lifecycle & Multi-Project Rules', () => {
    it('allows OWNER and ADMIN to link owned ACTIVE installations, while rejecting DEVELOPER, VIEWER, and non-members', async () => {
      const owner = await registerUser('link-rbac-owner');
      const admin = await registerUser('link-rbac-admin');
      const dev = await registerUser('link-rbac-dev');
      const viewer = await registerUser('link-rbac-viewer');
      const outsider = await registerUser('link-rbac-outsider');

      const project1 = await createProject(owner.accessToken, 'Owner Link Project');
      const project2 = await createProject(owner.accessToken, 'Admin Link Project');
      for (const proj of [project1, project2]) {
        await addProjectMember(owner.accessToken, proj.id, admin.email, 'ADMIN');
        await addProjectMember(owner.accessToken, proj.id, dev.email, 'DEVELOPER');
        await addProjectMember(owner.accessToken, proj.id, viewer.email, 'VIEWER');
      }

      const ownerInst = await seedInstallation({ userId: owner.id });
      const adminInst = await seedInstallation({ userId: admin.id });

      // DEVELOPER & VIEWER rejected (403 FORBIDDEN_PROJECT_ACTION)
      for (const actor of [dev, viewer]) {
        const devInst = await seedInstallation({ userId: actor.id });
        const forbiddenRes = await request(app)
          .put(`/api/v1/projects/${project1.id}/github/installation`)
          .set('Authorization', `Bearer ${actor.accessToken}`)
          .send({ installationId: devInst.githubInstallationId.toString() });
        expect(forbiddenRes.status).toBe(403);
        expect((forbiddenRes.body as ApiErrorResponse).error.code).toBe('FORBIDDEN_PROJECT_ACTION');
      }

      // Non-member rejected (404 PROJECT_NOT_FOUND)
      const outsiderInst = await seedInstallation({ userId: outsider.id });
      const outsiderRes = await request(app)
        .put(`/api/v1/projects/${project1.id}/github/installation`)
        .set('Authorization', `Bearer ${outsider.accessToken}`)
        .send({ installationId: outsiderInst.githubInstallationId.toString() });
      expect(outsiderRes.status).toBe(404);

      // OWNER links own ACTIVE installation
      const ownerLinkRes = await request(app)
        .put(`/api/v1/projects/${project1.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ installationId: ownerInst.githubInstallationId.toString() });
      expect(ownerLinkRes.status).toBe(200);
      const ownerConn = (ownerLinkRes.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data;
      expect(ownerConn.linkedByUserId).toBe(owner.id);
      expect(ownerConn.installation?.connectedByUserId).toBe(owner.id);

      // ADMIN links their own ACTIVE installation to project2 without transferring installation ownership
      const adminLinkRes = await request(app)
        .put(`/api/v1/projects/${project2.id}/github/installation`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ installationId: adminInst.githubInstallationId.toString() });
      expect(adminLinkRes.status).toBe(200);
      const adminConn = (adminLinkRes.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data;
      expect(adminConn.linkedByUserId).toBe(admin.id);
      expect(adminConn.installation?.connectedByUserId).toBe(admin.id);

      // Same installation can also be linked to multiple projects owned/managed by installation owner
      const project3 = await createProject(owner.accessToken, 'Multi-Project Second Link');
      const multiRes = await request(app)
        .put(`/api/v1/projects/${project3.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ installationId: ownerInst.githubInstallationId.toString() });
      expect(multiRes.status).toBe(200);
      expect(
        (multiRes.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data.installation?.id,
      ).toBe(ownerInst.id);
    });

    it('rejects linking another user installation, non-ACTIVE installations, invalid IDs, and prevents silent replacement', async () => {
      const owner = await registerUser('link-guards-owner');
      const otherUser = await registerUser('link-guards-other');
      const project = await createProject(owner.accessToken, 'Link Guards Project');

      const otherUserInst = await seedInstallation({ userId: otherUser.id });
      const suspendedInst = await seedInstallation({
        userId: owner.id,
        suspendedAt: new Date('2026-12-06T08:00:00.000Z'),
      });
      const disconnectedInst = await seedInstallation({
        userId: owner.id,
        status: 'DISCONNECTED',
        disconnectedAt: new Date('2026-12-06T09:00:00.000Z'),
      });
      const uninstalledInst = await seedInstallation({
        userId: owner.id,
        status: 'UNINSTALLED',
        uninstalledAt: new Date('2026-12-06T10:00:00.000Z'),
      });

      // Another user's installation -> 404 (no installation existence leak)
      const foreignInstRes = await request(app)
        .put(`/api/v1/projects/${project.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ installationId: otherUserInst.githubInstallationId.toString() });
      expect(foreignInstRes.status).toBe(404);
      expect((foreignInstRes.body as ApiErrorResponse).error.code).toBe(
        'GITHUB_INSTALLATION_NOT_FOUND',
      );

      // Non-ACTIVE installations rejected (409 GITHUB_INSTALLATION_NOT_ACTIVE)
      for (const badInst of [suspendedInst, disconnectedInst, uninstalledInst]) {
        const res = await request(app)
          .put(`/api/v1/projects/${project.id}/github/installation`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ installationId: badInst.githubInstallationId.toString() });
        expect(res.status).toBe(409);
        expect((res.body as ApiErrorResponse).error.code).toBe('GITHUB_INSTALLATION_NOT_ACTIVE');
      }

      // Invalid body IDs rejected with 400 VALIDATION_ERROR
      for (const invalidBody of [
        { installationId: 12345 },
        { installationId: '0' },
        { installationId: '-10' },
        { installationId: 'not-a-number' },
        { installationId: '9223372036854775808' },
        { installationId: owner.id },
      ]) {
        const badRes = await request(app)
          .put(`/api/v1/projects/${project.id}/github/installation`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send(invalidBody);
        expect(badRes.status).toBe(400);
        expect((badRes.body as ApiErrorResponse).error.code).toBe('VALIDATION_ERROR');
      }

      // Link first ACTIVE installation with large >53-bit BigInt ID
      const oddBigIntId = 9007199254740993n;
      const active1 = await seedInstallation({
        userId: owner.id,
        githubInstallationId: oddBigIntId,
      });
      const active2 = await seedInstallation({ userId: owner.id });

      const firstLink = await request(app)
        .put(`/api/v1/projects/${project.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ installationId: oddBigIntId.toString() });
      expect(firstLink.status).toBe(200);
      const firstConn = (firstLink.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data;
      expect(firstConn.installation?.githubInstallationId).toBe('9007199254740993');

      // Duplicate same-installation linking is idempotent (returns existing link cleanly)
      const duplicateLink = await request(app)
        .put(`/api/v1/projects/${project.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ installationId: oddBigIntId.toString() });
      expect(duplicateLink.status).toBe(200);
      const dupConn = (duplicateLink.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data;
      expect(dupConn.linkedAt).toBe(firstConn.linkedAt);

      // Different installation cannot silently replace existing link -> 409 PROJECT_GITHUB_ALREADY_LINKED
      const replaceAttempt = await request(app)
        .put(`/api/v1/projects/${project.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ installationId: active2.githubInstallationId.toString() });
      expect(replaceAttempt.status).toBe(409);
      expect((replaceAttempt.body as ApiErrorResponse).error.code).toBe(
        'PROJECT_GITHUB_ALREADY_LINKED',
      );

      // Existing link remains completely unchanged
      const afterFailedReplace = await prisma.projectGitHubInstallation.findUnique({
        where: { projectId: project.id },
      });
      expect(afterFailedReplace?.githubInstallationId).toBe(active1.id);
    });

    it('handles concurrent link races safely without replacement or linking a disconnected installation', async () => {
      const owner = await registerUser('link-conc-owner');
      const projectA = await createProject(owner.accessToken, 'Concurrent Link Project A');
      const inst1 = await seedInstallation({ userId: owner.id });
      const inst2 = await seedInstallation({ userId: owner.id });

      // Concurrent attempts to link two different installations to projectA
      const [res1, res2] = await Promise.all([
        request(app)
          .put(`/api/v1/projects/${projectA.id}/github/installation`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ installationId: inst1.githubInstallationId.toString() }),
        request(app)
          .put(`/api/v1/projects/${projectA.id}/github/installation`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ installationId: inst2.githubInstallationId.toString() }),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);

      const winnerInstUuid = res1.status === 200 ? inst1.id : inst2.id;
      const dbLink = await prisma.projectGitHubInstallation.findUnique({
        where: { projectId: projectA.id },
      });
      expect(dbLink?.githubInstallationId).toBe(winnerInstUuid);

      // Concurrent link vs local disconnect race never leaves a linked DISCONNECTED installation unless committed before disconnect
      const projectB = await createProject(owner.accessToken, 'Concurrent Disconnect Race');
      const instRace = await seedInstallation({ userId: owner.id });

      const [linkOutcome, disconnectOutcome] = await Promise.all([
        request(app)
          .put(`/api/v1/projects/${projectB.id}/github/installation`)
          .set('Authorization', `Bearer ${owner.accessToken}`)
          .send({ installationId: instRace.githubInstallationId.toString() }),
        request(app)
          .delete(`/api/v1/github/installations/${instRace.githubInstallationId.toString()}`)
          .set('Authorization', `Bearer ${owner.accessToken}`),
      ]);

      expect(disconnectOutcome.status).toBe(200);
      expect([200, 409]).toContain(linkOutcome.status);
    });
  });

  describe('Unlink Installation: RBAC, Lifecycle Preservation & Idempotency', () => {
    it('allows OWNER and ADMIN to unlink while preserving underlying installation and supporting idempotent repeats', async () => {
      const owner = await registerUser('unlink-owner');
      const admin = await registerUser('unlink-admin');
      const dev = await registerUser('unlink-dev');
      const viewer = await registerUser('unlink-viewer');
      const outsider = await registerUser('unlink-outsider');

      const project = await createProject(owner.accessToken, 'Unlink Project');
      await addProjectMember(owner.accessToken, project.id, admin.email, 'ADMIN');
      await addProjectMember(owner.accessToken, project.id, dev.email, 'DEVELOPER');
      await addProjectMember(owner.accessToken, project.id, viewer.email, 'VIEWER');

      const inst = await seedInstallation({ userId: owner.id });

      await request(app)
        .put(`/api/v1/projects/${project.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ installationId: inst.githubInstallationId.toString() })
        .expect(200);

      // DEVELOPER, VIEWER, and non-member cannot unlink
      for (const actor of [dev, viewer]) {
        const res = await request(app)
          .delete(`/api/v1/projects/${project.id}/github/installation`)
          .set('Authorization', `Bearer ${actor.accessToken}`);
        expect(res.status).toBe(403);
      }

      const outsiderRes = await request(app)
        .delete(`/api/v1/projects/${project.id}/github/installation`)
        .set('Authorization', `Bearer ${outsider.accessToken}`);
      expect(outsiderRes.status).toBe(404);

      // ADMIN unlinks
      const unlinkRes = await request(app)
        .delete(`/api/v1/projects/${project.id}/github/installation`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(unlinkRes.status).toBe(200);
      const unlinkData = (unlinkRes.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data;
      expect(unlinkData).toEqual({
        projectId: project.id,
        connected: false,
        installation: null,
        linkedByUserId: null,
        linkedAt: null,
      });

      // Underlying GitHubInstallation remains untouched (ACTIVE, timestamps preserved)
      const preservedInst = await gitHubInstallationRepository.findById(inst.id);
      expect(preservedInst).not.toBeNull();
      expect(preservedInst?.status).toBe('ACTIVE');
      expect(preservedInst?.disconnectedAt).toBeNull();
      expect(preservedInst?.uninstalledAt).toBeNull();
      expect(preservedInst?.suspendedAt).toBeNull();

      // Repeated unlink is idempotent (200 connected: false)
      const repeatUnlink = await request(app)
        .delete(`/api/v1/projects/${project.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(repeatUnlink.status).toBe(200);
      expect(
        (repeatUnlink.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data.connected,
      ).toBe(false);

      // After unlinking, project can link to a different ACTIVE installation
      const replacementInst = await seedInstallation({ userId: owner.id });
      const relinkRes = await request(app)
        .put(`/api/v1/projects/${project.id}/github/installation`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ installationId: replacementInst.githubInstallationId.toString() });
      expect(relinkRes.status).toBe(200);
      expect(
        (relinkRes.body as ApiSuccessResponse<ProjectGitHubConnectionDTO>).data.installation?.id,
      ).toBe(replacementInst.id);
    });
  });
});

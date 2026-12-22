import type {
  DeploymentArtifactDTO,
  DeploymentDTO,
  DeploymentEventDTO,
  PaginationMeta,
  ProjectEnvironmentDTO,
} from '@shipit/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  DeploymentDetailSnapshotView,
  DeploymentsCardView,
  formatShortSha,
} from '../src/components/projects/ProjectDeploymentsPanel';

function buildSampleDeployment(overrides: Partial<DeploymentDTO> = {}): DeploymentDTO {
  return {
    id: '99999999-9999-4999-8999-999999999999',
    projectId: '11111111-1111-4111-8111-111111111111',
    environmentId: '55555555-5555-4555-8555-555555555555',
    environmentType: 'PRODUCTION',
    environmentName: 'Production',
    environmentSlug: 'production',
    projectGitHubRepositoryId: '33333333-3333-4333-8333-333333333333',
    githubInstallationId: '9007199254740995',
    githubRepositoryId: '9007199254740999',
    repositoryOwner: 'shipit-org',
    repositoryName: 'api-service',
    repositoryFullName: 'shipit-org/api-service',
    repositoryHtmlUrl: 'https://github.com/shipit-org/api-service',
    repositoryIsPrivate: true,
    repositoryDefaultBranch: 'main',
    gitRef: 'main',
    commitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    commitMessage: 'chore: release v1.0',
    status: 'QUEUED',
    statusReason: null,
    attemptCount: 0,
    maxAttempts: 3,
    workerId: null,
    failureCode: null,
    failureMessage: null,
    buildLogs: null,
    buildLogsTruncated: false,
    buildDurationMs: null,
    outputSummary: null,
    artifact: null,
    framework: 'NEXTJS',
    runtime: 'NODEJS',
    runtimeVersion: '20.11',
    packageManager: 'PNPM',
    installCommand: 'pnpm install --frozen-lockfile',
    buildCommand: 'pnpm build',
    startCommand: 'pnpm start',
    rootDirectory: 'apps/web',
    outputDirectory: '.next',
    buildMetadata: { edge: true },
    environmentConfigOverrides: { buildCommand: 'pnpm build:prod' },
    createdByUser: {
      id: '44444444-4444-4444-8444-444444444444',
      name: 'Alice Owner',
      email: 'alice@shipit.dev',
    },
    cancelledByUser: null,
    queuedAt: '2026-12-17T12:00:00.000Z',
    claimedAt: null,
    startedAt: null,
    cancelRequestedAt: null,
    cancelledAt: null,
    finishedAt: null,
    createdAt: '2026-12-17T12:00:00.000Z',
    updatedAt: '2026-12-17T12:00:00.000Z',
    ...overrides,
  };
}

describe('Phase 2.3.2 & 2.3.3.1 — Deployment Lifecycle & Worker Orchestration Frontend UI (Static Render)', () => {
  const sampleEnv: ProjectEnvironmentDTO = {
    id: '55555555-5555-4555-8555-555555555555',
    projectId: '11111111-1111-4111-8111-111111111111',
    type: 'PRODUCTION',
    name: 'Production',
    slug: 'production',
    description: null,
    branch: 'main',
    autoDeploy: false,
    isDefault: true,
    deploymentConfigOverrides: {},
    variableCount: 1,
    createdByUserId: '44444444-4444-4444-8444-444444444444',
    createdAt: '2026-12-17T10:00:00.000Z',
    updatedAt: '2026-12-17T10:00:00.000Z',
  };

  it('renders deployment history, worker statuses (QUEUED/RUNNING/CANCELLED/FAILED), RBAC action gating, and pagination', () => {
    const queued = buildSampleDeployment({ status: 'QUEUED' });
    const running = buildSampleDeployment({
      id: '77777777-7777-4777-8777-777777777777',
      status: 'RUNNING',
      attemptCount: 1,
      workerId: 'shipit-worker-1',
    });
    const cancelled = buildSampleDeployment({
      id: '88888888-8888-4888-8888-888888888888',
      status: 'CANCELLED',
      cancelledAt: '2026-12-17T12:05:00.000Z',
      cancelledByUser: {
        id: '44444444-4444-4444-8444-444444444444',
        name: 'Alice Owner',
        email: 'alice@shipit.dev',
      },
      statusReason: 'Superseded',
    });

    const pagination: PaginationMeta = {
      page: 1,
      limit: 10,
      total: 12,
      totalPages: 2,
      hasNextPage: true,
      hasPreviousPage: false,
    };

    expect(formatShortSha(queued.commitSha)).toBe('a1b2c3d4');

    const ownerHtml = renderToStaticMarkup(
      <DeploymentsCardView
        canManage={true}
        canQueueDeployment={true}
        hasEnvironments={true}
        selectedRepositoryStatus="ACTIVE"
        environments={[sampleEnv]}
        deployments={[queued, running, cancelled]}
        pagination={pagination}
        isLoading={false}
        isError={false}
        errorMessage=""
        onRetry={vi.fn()}
        environmentFilter=""
        statusFilter=""
        onEnvironmentFilterChange={vi.fn()}
        onStatusFilterChange={vi.fn()}
        onPageChange={vi.fn()}
        feedback={null}
        onOpenCreate={vi.fn()}
        onOpenDetail={vi.fn()}
        onOpenCancel={vi.fn()}
      />,
    );

    expect(ownerHtml).toContain('Queue Deployment');
    expect(ownerHtml).toContain('Isolated build sandboxes are not enabled in production yet.');
    expect(ownerHtml).toContain('QUEUED');
    expect(ownerHtml).toContain('RUNNING');
    expect(ownerHtml).toContain('Attempt 1/3');
    expect(ownerHtml).toContain('CANCELLED');
    expect(ownerHtml).toContain('a1b2c3d4');
    expect(ownerHtml).toContain('Alice Owner');
    expect(ownerHtml).toContain('Cancel');
    expect(ownerHtml).toContain('Page 1 of 2 (12 total)');

    const viewerHtml = renderToStaticMarkup(
      <DeploymentsCardView
        canManage={false}
        canQueueDeployment={false}
        hasEnvironments={true}
        selectedRepositoryStatus="ACTIVE"
        environments={[sampleEnv]}
        deployments={[running]}
        pagination={null}
        isLoading={false}
        isError={false}
        errorMessage=""
        onRetry={vi.fn()}
        environmentFilter=""
        statusFilter=""
        onEnvironmentFilterChange={vi.fn()}
        onStatusFilterChange={vi.fn()}
        onPageChange={vi.fn()}
        feedback={null}
        onOpenCreate={vi.fn()}
        onOpenDetail={vi.fn()}
        onOpenCancel={vi.fn()}
      />,
    );

    expect(viewerHtml).toContain('Only project Owners and Admins can queue or cancel deployments.');
    expect(viewerHtml).not.toContain('Queue Deployment');
    expect(viewerHtml).not.toContain('>Cancel<');
  });

  it('renders loading, empty, error, snapshot details, and execution event timeline safely', () => {
    const emptyHtml = renderToStaticMarkup(
      <DeploymentsCardView
        canManage={true}
        canQueueDeployment={true}
        hasEnvironments={true}
        selectedRepositoryStatus="ACTIVE"
        environments={[sampleEnv]}
        deployments={[]}
        pagination={null}
        isLoading={false}
        isError={false}
        errorMessage=""
        onRetry={vi.fn()}
        environmentFilter=""
        statusFilter=""
        onEnvironmentFilterChange={vi.fn()}
        onStatusFilterChange={vi.fn()}
        onPageChange={vi.fn()}
        feedback={null}
        onOpenCreate={vi.fn()}
        onOpenDetail={vi.fn()}
        onOpenCancel={vi.fn()}
      />,
    );
    expect(emptyHtml).toContain('No deployments recorded');

    const errorHtml = renderToStaticMarkup(
      <DeploymentsCardView
        canManage={true}
        canQueueDeployment={true}
        hasEnvironments={true}
        selectedRepositoryStatus="ACTIVE"
        environments={[sampleEnv]}
        deployments={[]}
        pagination={null}
        isLoading={false}
        isError={true}
        errorMessage="Deployment service unavailable"
        onRetry={vi.fn()}
        environmentFilter=""
        statusFilter=""
        onEnvironmentFilterChange={vi.fn()}
        onStatusFilterChange={vi.fn()}
        onPageChange={vi.fn()}
        feedback={null}
        onOpenCreate={vi.fn()}
        onOpenDetail={vi.fn()}
        onOpenCancel={vi.fn()}
      />,
    );
    expect(errorHtml).toContain('Deployment service unavailable');
    expect(errorHtml).toContain('Retry');

    const sampleEvents: DeploymentEventDTO[] = [
      {
        id: '10101010-1010-4010-8010-101010101010',
        deploymentId: '99999999-9999-4999-8999-999999999999',
        projectId: '11111111-1111-4111-8111-111111111111',
        sequence: 1,
        type: 'DEPLOYMENT_QUEUED',
        actorType: 'USER',
        actorUserId: '44444444-4444-4444-8444-444444444444',
        workerId: null,
        message: 'Deployment queued for Production (main)',
        metadata: { gitRef: 'main' },
        createdAt: '2026-12-17T12:00:00.000Z',
      },
      {
        id: '20202020-2020-4020-8020-202020202020',
        deploymentId: '99999999-9999-4999-8999-999999999999',
        projectId: '11111111-1111-4111-8111-111111111111',
        sequence: 2,
        type: 'DEPLOYMENT_CLAIMED',
        actorType: 'WORKER',
        actorUserId: null,
        workerId: 'shipit-worker-1',
        message: 'Claimed by worker shipit-worker-1 (attempt 1/3)',
        metadata: { attemptCount: 1 },
        createdAt: '2026-12-17T12:00:05.000Z',
      },
    ];

    const detailHtml = renderToStaticMarkup(
      <DeploymentDetailSnapshotView
        deployment={buildSampleDeployment({
          status: 'RUNNING',
          attemptCount: 1,
          workerId: 'shipit-worker-1',
          buildDurationMs: 1450,
          buildLogs: 'pnpm build\nBuilt dist cleanly',
          buildLogsTruncated: true,
          outputSummary: {
            directory: 'dist',
            fileCount: 4,
            totalBytes: 2048,
            digestSha256: 'a'.repeat(64),
          },
          claimedAt: '2026-12-17T12:00:05.000Z',
          startedAt: '2026-12-17T12:00:06.000Z',
        })}
        events={sampleEvents}
      />,
    );
    expect(detailHtml).toContain('shipit-org/api-service');
    expect(detailHtml).toContain('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678');
    expect(detailHtml).toContain('Sandbox Build Output');
    expect(detailHtml).toContain('4 files · 2048 B');
    expect(detailHtml).toContain('Duration: 1450ms');
    expect(detailHtml).toContain('Built dist cleanly');
    expect(detailHtml).toContain('Truncated');
    expect(detailHtml).toContain('Execution Event Timeline');
    expect(detailHtml).toContain('#1');
    expect(detailHtml).toContain('DEPLOYMENT_CLAIMED');
    expect(detailHtml).toContain('shipit-worker-1');
    expect(detailHtml).not.toContain('Download Artifact');
  });

  it('renders build artifact download and status states cleanly without misleading controls', () => {
    const baseArtifact: DeploymentArtifactDTO = {
      id: '77777777-7777-4777-8777-777777777777',
      deploymentId: '99999999-9999-4999-8999-999999999999',
      projectId: '11111111-1111-4111-8111-111111111111',
      attemptCount: 1,
      storageProvider: 'S3',
      state: 'AVAILABLE',
      sha256Digest: 'b'.repeat(64),
      manifestSha256: 'c'.repeat(64),
      totalBytes: 4096,
      uncompressedBytes: 8192,
      fileCount: 7,
      outputDirectory: 'dist',
      contentType: 'application/gzip',
      failureCode: null,
      failureMessage: null,
      uploadedAt: '2026-12-22T10:00:00.000Z',
      verifiedAt: '2026-12-22T10:00:00.000Z',
      expiresAt: '2027-01-21T10:00:00.000Z',
      deletedAt: null,
      createdAt: '2026-12-22T09:59:50.000Z',
      updatedAt: '2026-12-22T10:00:00.000Z',
    };

    const availableHtml = renderToStaticMarkup(
      <DeploymentDetailSnapshotView
        deployment={buildSampleDeployment({
          status: 'SUCCEEDED',
          artifact: baseArtifact,
        })}
        onDownloadArtifact={vi.fn()}
      />,
    );
    expect(availableHtml).toContain('Build Artifact');
    expect(availableHtml).toContain('AVAILABLE');
    expect(availableHtml).toContain('7 files');
    expect(availableHtml).toContain('4.0 KiB (4096 B)');
    expect(availableHtml).toContain('bbbbbbbbbbbbbbbb');
    expect(availableHtml).toContain('Download Artifact');

    const errorAndLoadingHtml = renderToStaticMarkup(
      <DeploymentDetailSnapshotView
        deployment={buildSampleDeployment({
          status: 'SUCCEEDED',
          artifact: baseArtifact,
        })}
        onDownloadArtifact={vi.fn()}
        isDownloadingArtifact={true}
        artifactDownloadError="Build artifact retention period has expired"
      />,
    );
    expect(errorAndLoadingHtml).toContain('Build artifact retention period has expired');
    expect(errorAndLoadingHtml).toContain('disabled=""');

    for (const nonDownloadable of [
      {
        state: 'FAILED' as const,
        failureCode: 'ARTIFACT_UPLOAD_FAILED',
        failureMessage: 'Object storage timed out during transfer',
      },
      { state: 'UPLOADING' as const },
      { state: 'EXPIRED' as const },
      { state: 'DELETED' as const },
    ]) {
      const html = renderToStaticMarkup(
        <DeploymentDetailSnapshotView
          deployment={buildSampleDeployment({
            status: 'SUCCEEDED',
            artifact: { ...baseArtifact, ...nonDownloadable },
          })}
          onDownloadArtifact={vi.fn()}
        />,
      );
      expect(html).toContain(nonDownloadable.state);
      expect(html).not.toContain('Download Artifact');
    }
  });
});

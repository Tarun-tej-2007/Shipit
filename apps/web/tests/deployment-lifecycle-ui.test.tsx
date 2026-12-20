import type { DeploymentDTO, PaginationMeta, ProjectEnvironmentDTO } from '@shipit/shared';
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
    cancelledAt: null,
    createdAt: '2026-12-17T12:00:00.000Z',
    updatedAt: '2026-12-17T12:00:00.000Z',
    ...overrides,
  };
}

describe('Phase 2.3.2 — Deployment Lifecycle Frontend UI (Static Render & Helpers)', () => {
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

  it('renders deployment history, QUEUED/CANCELLED badges, RBAC action gating, and pagination controls', () => {
    const queued = buildSampleDeployment({ status: 'QUEUED' });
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
        deployments={[queued, cancelled]}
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
    expect(ownerHtml).toContain('Build and runtime execution workers are not enabled in this milestone.');
    expect(ownerHtml).toContain('QUEUED');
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
        deployments={[queued]}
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

  it('renders loading, empty, and error states plus immutable DeploymentDetailSnapshotView', () => {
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

    const detailHtml = renderToStaticMarkup(
      <DeploymentDetailSnapshotView deployment={buildSampleDeployment()} />,
    );
    expect(detailHtml).toContain('shipit-org/api-service');
    expect(detailHtml).toContain('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678');
    expect(detailHtml).toContain('9007199254740999');
    expect(detailHtml).toContain('NEXTJS');
    expect(detailHtml).toContain('pnpm build:prod');
    expect(detailHtml).toContain('execution runner is not active');
  });
});

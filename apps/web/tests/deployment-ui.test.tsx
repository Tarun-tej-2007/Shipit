import type {
  EnvironmentVariableDTO,
  ProjectDeploymentConfigConnectionDTO,
  ProjectDetailDTO,
  ProjectEnvironmentDTO,
} from '@shipit/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  DeploymentConfigCardView,
  formStateFromConnection,
} from '../src/components/projects/ProjectDeploymentConfigPanel';
import {
  EnvironmentsCardView,
  formatVariableDisplayValue,
} from '../src/components/projects/ProjectEnvironmentsPanel';

function buildProject(role: ProjectDetailDTO['currentUserRole']): ProjectDetailDTO {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'ShipIt Core',
    slug: 'shipit-core',
    description: 'Deployment platform service',
    defaultBranch: 'main',
    ownerId: '44444444-4444-4444-8444-444444444444',
    createdAt: '2026-12-17T10:00:00.000Z',
    updatedAt: '2026-12-17T10:00:00.000Z',
    currentUserRole: role,
    members: [],
  };
}

describe('Phase 2.3.1 — Deployment Config & Environment Frontend UI', () => {
  it('renders DeploymentConfigCardView for configured OWNER and read-only VIEWER roles', () => {
    const connection: ProjectDeploymentConfigConnectionDTO = {
      projectId: '11111111-1111-4111-8111-111111111111',
      configured: true,
      config: {
        id: '22222222-2222-4222-8222-222222222222',
        projectId: '11111111-1111-4111-8111-111111111111',
        projectGitHubRepositoryId: '33333333-3333-4333-8333-333333333333',
        githubRepositoryId: '9007199254740999',
        repositoryFullName: 'shipit-org/api-service',
        framework: 'FASTAPI',
        runtime: 'PYTHON',
        runtimeVersion: '3.12',
        packageManager: 'UV',
        installCommand: 'uv sync --frozen',
        buildCommand: null,
        startCommand: 'uvicorn app:app',
        rootDirectory: 'services/api',
        outputDirectory: null,
        buildMetadata: { workers: 4 },
        updatedByUserId: '44444444-4444-4444-8444-444444444444',
        createdAt: '2026-12-17T10:00:00.000Z',
        updatedAt: '2026-12-17T10:05:00.000Z',
      },
    };

    const form = formStateFromConnection(connection);
    expect(form.framework).toBe('FASTAPI');
    expect(form.runtime).toBe('PYTHON');
    expect(form.packageManager).toBe('UV');
    expect(form.rootDirectory).toBe('services/api');

    const ownerHtml = renderToStaticMarkup(
      <DeploymentConfigCardView
        project={buildProject('OWNER')}
        connection={connection}
        isLoading={false}
        isError={false}
        loadErrorMessage=""
        onRetry={vi.fn()}
        canManage={true}
        form={form}
        setForm={vi.fn()}
        fieldErrors={{}}
        feedback={{ kind: 'success', message: 'Deployment configuration saved.' }}
        isSaving={false}
        onReset={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    expect(ownerHtml).toContain('shipit-org/api-service');
    expect(ownerHtml).toContain('Configured');
    expect(ownerHtml).toContain('Save Configuration');
    expect(ownerHtml).toContain('Deployment configuration saved.');

    const viewerHtml = renderToStaticMarkup(
      <DeploymentConfigCardView
        project={buildProject('VIEWER')}
        connection={connection}
        isLoading={false}
        isError={false}
        loadErrorMessage=""
        onRetry={vi.fn()}
        canManage={false}
        form={form}
        setForm={vi.fn()}
        fieldErrors={{}}
        feedback={null}
        isSaving={false}
        onReset={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    expect(viewerHtml).toContain('Only project Owners and Admins can modify deployment configuration.');
    expect(viewerHtml).not.toContain('Save Configuration');
  });

  it('masks secret environment variables, renders environment tabs, and gates mutations by role', () => {
    const prodEnv: ProjectEnvironmentDTO = {
      id: '55555555-5555-4555-8555-555555555555',
      projectId: '11111111-1111-4111-8111-111111111111',
      type: 'PRODUCTION',
      name: 'Production',
      slug: 'production',
      description: 'Live production traffic',
      branch: 'main',
      autoDeploy: true,
      isDefault: true,
      deploymentConfigOverrides: { buildCommand: 'pnpm build:prod' },
      variableCount: 2,
      createdByUserId: '44444444-4444-4444-8444-444444444444',
      createdAt: '2026-12-17T10:00:00.000Z',
      updatedAt: '2026-12-17T10:00:00.000Z',
    };

    const secretVariable: EnvironmentVariableDTO = {
      id: '66666666-6666-4666-8666-666666666666',
      projectId: prodEnv.projectId,
      environmentId: prodEnv.id,
      key: 'STRIPE_SECRET',
      isSecret: true,
      value: null,
      maskedValue: '••••••••',
      createdByUserId: '44444444-4444-4444-8444-444444444444',
      updatedByUserId: '44444444-4444-4444-8444-444444444444',
      createdAt: '2026-12-17T10:00:00.000Z',
      updatedAt: '2026-12-17T10:00:00.000Z',
    };
    const plainVariable: EnvironmentVariableDTO = {
      id: '77777777-7777-4777-8777-777777777777',
      projectId: prodEnv.projectId,
      environmentId: prodEnv.id,
      key: 'PUBLIC_APP_NAME',
      isSecret: false,
      value: 'ShipIt',
      maskedValue: null,
      createdByUserId: '44444444-4444-4444-8444-444444444444',
      updatedByUserId: '44444444-4444-4444-8444-444444444444',
      createdAt: '2026-12-17T10:00:00.000Z',
      updatedAt: '2026-12-17T10:00:00.000Z',
    };
    const variables: EnvironmentVariableDTO[] = [secretVariable, plainVariable];

    expect(formatVariableDisplayValue(secretVariable)).toBe('••••••••');
    expect(formatVariableDisplayValue(plainVariable)).toBe('ShipIt');

    const adminHtml = renderToStaticMarkup(
      <EnvironmentsCardView
        project={buildProject('ADMIN')}
        canManage={true}
        environments={[prodEnv]}
        activeEnv={prodEnv}
        onSelectEnv={vi.fn()}
        environmentsLoading={false}
        environmentsError={false}
        environmentsErrorMessage=""
        onRetryEnvironments={vi.fn()}
        variables={variables}
        variablesLoading={false}
        variablesError={false}
        variablesErrorMessage=""
        onRetryVariables={vi.fn()}
        feedback={null}
        availableTypes={['DEVELOPMENT', 'PREVIEW']}
        isInitializingDefaults={false}
        onInitDefaults={vi.fn()}
        onOpenCreateEnv={vi.fn()}
        onOpenEditEnv={vi.fn()}
        onOpenDeleteEnv={vi.fn()}
        onOpenCreateVar={vi.fn()}
        onOpenEditVar={vi.fn()}
        onOpenDeleteVar={vi.fn()}
      />,
    );

    expect(adminHtml).toContain('STRIPE_SECRET');
    expect(adminHtml).toContain('••••••••');
    expect(adminHtml).toContain('PUBLIC_APP_NAME');
    expect(adminHtml).toContain('ShipIt');
    expect(adminHtml).toContain('Add Variable');
    expect(adminHtml).toContain('buildCommand=pnpm build:prod');

    const devHtml = renderToStaticMarkup(
      <EnvironmentsCardView
        project={buildProject('DEVELOPER')}
        canManage={false}
        environments={[prodEnv]}
        activeEnv={prodEnv}
        onSelectEnv={vi.fn()}
        environmentsLoading={false}
        environmentsError={false}
        environmentsErrorMessage=""
        onRetryEnvironments={vi.fn()}
        variables={variables}
        variablesLoading={false}
        variablesError={false}
        variablesErrorMessage=""
        onRetryVariables={vi.fn()}
        feedback={null}
        availableTypes={['DEVELOPMENT', 'PREVIEW']}
        isInitializingDefaults={false}
        onInitDefaults={vi.fn()}
        onOpenCreateEnv={vi.fn()}
        onOpenEditEnv={vi.fn()}
        onOpenDeleteEnv={vi.fn()}
        onOpenCreateVar={vi.fn()}
        onOpenEditVar={vi.fn()}
        onOpenDeleteVar={vi.fn()}
      />,
    );

    expect(devHtml).toContain('Secret values remain masked');
    expect(devHtml).not.toContain('Add Variable');
    expect(devHtml).not.toContain('Initialize Defaults');
  });
});

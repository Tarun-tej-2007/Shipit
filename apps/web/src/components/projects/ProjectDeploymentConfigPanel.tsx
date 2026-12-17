import {
  DEPLOYMENT_FRAMEWORKS,
  DEPLOYMENT_PACKAGE_MANAGERS,
  DEPLOYMENT_RUNTIMES,
  type DeploymentFramework,
  type DeploymentPackageManager,
  type DeploymentRuntime,
  type ProjectDeploymentConfigConnectionDTO,
  type ProjectDetailDTO,
  type UpdateProjectDeploymentConfigInput,
  updateProjectDeploymentConfigSchema,
} from '@shipit/shared';
import { CheckCircle2, Cpu, GitBranch, Lock, RotateCcw, Save, ShieldAlert } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import {
  useProjectDeploymentConfig,
  useUpsertProjectDeploymentConfig,
} from '../../hooks/useProjects';
import { ApiClientError } from '../../lib/api';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, CardHeader } from '../ui/Card';
import { Input } from '../ui/Input';

interface ProjectDeploymentConfigPanelProps {
  project: ProjectDetailDTO;
}

export interface DeploymentConfigFormState {
  framework: DeploymentFramework;
  runtime: DeploymentRuntime;
  runtimeVersion: string;
  packageManager: DeploymentPackageManager | '';
  rootDirectory: string;
  outputDirectory: string;
  installCommand: string;
  buildCommand: string;
  startCommand: string;
  buildMetadataText: string;
}

const DEFAULT_FORM_STATE: DeploymentConfigFormState = {
  framework: 'NONE',
  runtime: 'NODEJS',
  runtimeVersion: '',
  packageManager: 'PNPM',
  rootDirectory: '.',
  outputDirectory: '',
  installCommand: '',
  buildCommand: '',
  startCommand: '',
  buildMetadataText: '{}',
};

export function formStateFromConnection(
  connection: ProjectDeploymentConfigConnectionDTO | undefined,
): DeploymentConfigFormState {
  const config = connection?.config;
  if (!config) {
    return { ...DEFAULT_FORM_STATE };
  }
  return {
    framework: config.framework,
    runtime: config.runtime,
    runtimeVersion: config.runtimeVersion ?? '',
    packageManager: config.packageManager ?? '',
    rootDirectory: config.rootDirectory,
    outputDirectory: config.outputDirectory ?? '',
    installCommand: config.installCommand ?? '',
    buildCommand: config.buildCommand ?? '',
    startCommand: config.startCommand ?? '',
    buildMetadataText: JSON.stringify(config.buildMetadata ?? {}, null, 2),
  };
}

const SELECT_CLASSNAME =
  'h-9 w-full rounded-md border border-border-default bg-canvas px-3 text-sm text-zinc-100 focus:border-sky-500 focus:outline-none focus:ring-1 focus:ring-sky-500/40 disabled:cursor-not-allowed disabled:opacity-60';

export function ProjectDeploymentConfigPanel({ project }: ProjectDeploymentConfigPanelProps) {
  const canManage =
    project.currentUserRole === 'OWNER' || project.currentUserRole === 'ADMIN';

  const configQuery = useProjectDeploymentConfig(project.id);
  const saveMutation = useUpsertProjectDeploymentConfig(project.id);

  const [form, setForm] = useState<DeploymentConfigFormState>(DEFAULT_FORM_STATE);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(
    null,
  );

  useEffect(() => {
    if (configQuery.data) {
      setForm(formStateFromConnection(configQuery.data));
      setFieldErrors({});
    }
  }, [configQuery.data]);

  function handleReset() {
    setForm(formStateFromConnection(configQuery.data));
    setFieldErrors({});
    setFeedback(null);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage) {
      return;
    }

    setFieldErrors({});
    setFeedback(null);

    let parsedMetadata: Record<string, string | number | boolean | null> = {};
    const trimmedMeta = form.buildMetadataText.trim();
    if (trimmedMeta.length > 0) {
      try {
        const rawJson: unknown = JSON.parse(trimmedMeta);
        if (typeof rawJson !== 'object' || rawJson === null || Array.isArray(rawJson)) {
          setFieldErrors({ buildMetadata: 'Build metadata must be a JSON object.' });
          return;
        }
        parsedMetadata = rawJson as Record<string, string | number | boolean | null>;
      } catch {
        setFieldErrors({ buildMetadata: 'Build metadata must be valid JSON.' });
        return;
      }
    }

    const candidate: UpdateProjectDeploymentConfigInput = {
      framework: form.framework,
      runtime: form.runtime,
      runtimeVersion: form.runtimeVersion.trim() === '' ? null : form.runtimeVersion.trim(),
      packageManager: form.packageManager === '' ? null : form.packageManager,
      rootDirectory: form.rootDirectory.trim() === '' ? '.' : form.rootDirectory.trim(),
      outputDirectory: form.outputDirectory.trim() === '' ? null : form.outputDirectory.trim(),
      installCommand: form.installCommand.trim() === '' ? null : form.installCommand.trim(),
      buildCommand: form.buildCommand.trim() === '' ? null : form.buildCommand.trim(),
      startCommand: form.startCommand.trim() === '' ? null : form.startCommand.trim(),
      buildMetadata: parsedMetadata,
    };

    const parsed = updateProjectDeploymentConfigSchema.safeParse(candidate);
    if (!parsed.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? 'form');
        if (!nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setFieldErrors(nextErrors);
      setFeedback({
        kind: 'error',
        message: 'Please fix the highlighted configuration fields before saving.',
      });
      return;
    }

    saveMutation.mutate(parsed.data, {
      onSuccess: () => {
        setFeedback({
          kind: 'success',
          message: 'Deployment configuration saved.',
        });
      },
      onError: (err) => {
        setFeedback({
          kind: 'error',
          message:
            err instanceof ApiClientError
              ? err.message
              : 'Failed to save deployment configuration.',
        });
      },
    });
  }

  return (
    <DeploymentConfigCardView
      project={project}
      connection={configQuery.data}
      isLoading={configQuery.isLoading}
      isError={configQuery.isError}
      loadErrorMessage={
        configQuery.error instanceof ApiClientError
          ? configQuery.error.message
          : 'Unable to load deployment configuration.'
      }
      onRetry={() => void configQuery.refetch()}
      canManage={canManage}
      form={form}
      setForm={setForm}
      fieldErrors={fieldErrors}
      feedback={feedback}
      isSaving={saveMutation.isPending}
      onReset={handleReset}
      onSubmit={handleSubmit}
    />
  );
}

interface DeploymentConfigCardViewProps {
  project: ProjectDetailDTO;
  connection: ProjectDeploymentConfigConnectionDTO | undefined;
  isLoading: boolean;
  isError: boolean;
  loadErrorMessage: string;
  onRetry: () => void;
  canManage: boolean;
  form: DeploymentConfigFormState;
  setForm: (next: DeploymentConfigFormState) => void;
  fieldErrors: Record<string, string>;
  feedback: { kind: 'success' | 'error'; message: string } | null;
  isSaving: boolean;
  onReset: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

export function DeploymentConfigCardView({
  project: _project,
  connection,
  isLoading,
  isError,
  loadErrorMessage,
  onRetry,
  canManage,
  form,
  setForm,
  fieldErrors,
  feedback,
  isSaving,
  onReset,
  onSubmit,
}: DeploymentConfigCardViewProps) {
  const configured = Boolean(connection?.configured && connection.config);
  const config = connection?.config ?? null;

  return (
    <Card>
      <CardHeader
        title="Deployment Configuration"
        description="Runtime, package manager, build commands, and repository root settings for this project."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={configured ? 'success' : 'neutral'}>
              {configured ? 'Configured' : 'Default Unsaved'}
            </Badge>
            {config?.repositoryFullName ? (
              <Badge tone="info" className="font-mono">
                <GitBranch className="mr-1 h-3 w-3" />
                {config.repositoryFullName}
              </Badge>
            ) : null}
          </div>
        }
      />

      {isLoading ? (
        <div className="space-y-3">
          <div className="h-12 animate-pulse rounded-md bg-surface-elevated" />
          <div className="h-28 animate-pulse rounded-md bg-surface-elevated" />
        </div>
      ) : isError ? (
        <div className="flex items-start justify-between gap-3 rounded-md border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
          <div className="flex items-start gap-2">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>{loadErrorMessage}</span>
          </div>
          <Button variant="secondary" size="sm" onClick={onRetry}>
            Retry
          </Button>
        </div>
      ) : (
        <form onSubmit={onSubmit} className="space-y-4">
          {!canManage ? (
            <div className="flex items-center gap-2 rounded-md border border-border-default bg-surface-elevated/70 px-3 py-2 text-xs text-zinc-400">
              <Lock className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
              <span>Only project Owners and Admins can modify deployment configuration.</span>
            </div>
          ) : null}

          {feedback ? (
            <div
              className={`flex items-start gap-2 rounded-md border px-3.5 py-2.5 text-xs ${
                feedback.kind === 'success'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
              }`}
            >
              {feedback.kind === 'success' ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
              ) : (
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              )}
              <span>{feedback.message}</span>
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1.5">
              <label
                htmlFor="deploy-framework"
                className="block text-xs font-medium text-zinc-300"
              >
                Framework
              </label>
              <select
                id="deploy-framework"
                value={form.framework}
                disabled={!canManage}
                onChange={(e) =>
                  setForm({ ...form, framework: e.target.value as DeploymentFramework })
                }
                className={SELECT_CLASSNAME}
              >
                {DEPLOYMENT_FRAMEWORKS.map((fw) => (
                  <option key={fw} value={fw}>
                    {fw}
                  </option>
                ))}
              </select>
              {fieldErrors.framework ? (
                <p className="text-xs text-rose-400">{fieldErrors.framework}</p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <label htmlFor="deploy-runtime" className="block text-xs font-medium text-zinc-300">
                Runtime
              </label>
              <select
                id="deploy-runtime"
                value={form.runtime}
                disabled={!canManage}
                onChange={(e) =>
                  setForm({ ...form, runtime: e.target.value as DeploymentRuntime })
                }
                className={SELECT_CLASSNAME}
              >
                {DEPLOYMENT_RUNTIMES.map((rt) => (
                  <option key={rt} value={rt}>
                    {rt}
                  </option>
                ))}
              </select>
              {fieldErrors.runtime ? (
                <p className="text-xs text-rose-400">{fieldErrors.runtime}</p>
              ) : null}
            </div>

            <Input
              id="deploy-runtime-version"
              label="Runtime Version"
              value={form.runtimeVersion}
              disabled={!canManage}
              placeholder="e.g. 20.11, 3.12, 1.22"
              error={fieldErrors.runtimeVersion}
              onChange={(e) => setForm({ ...form, runtimeVersion: e.target.value })}
            />

            <div className="space-y-1.5">
              <label
                htmlFor="deploy-package-manager"
                className="block text-xs font-medium text-zinc-300"
              >
                Package Manager
              </label>
              <select
                id="deploy-package-manager"
                value={form.packageManager}
                disabled={!canManage}
                onChange={(e) =>
                  setForm({
                    ...form,
                    packageManager: e.target.value as DeploymentPackageManager | '',
                  })
                }
                className={SELECT_CLASSNAME}
              >
                <option value="">None / Not applicable</option>
                {DEPLOYMENT_PACKAGE_MANAGERS.map((pm) => (
                  <option key={pm} value={pm}>
                    {pm}
                  </option>
                ))}
              </select>
              {fieldErrors.packageManager ? (
                <p className="text-xs text-rose-400">{fieldErrors.packageManager}</p>
              ) : null}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Input
              id="deploy-root-dir"
              label="Root Directory"
              value={form.rootDirectory}
              disabled={!canManage}
              placeholder="."
              hint="Relative path inside the repository (e.g. . or apps/web)"
              error={fieldErrors.rootDirectory}
              className="font-mono text-xs"
              onChange={(e) => setForm({ ...form, rootDirectory: e.target.value })}
            />

            <Input
              id="deploy-output-dir"
              label="Output Directory"
              value={form.outputDirectory}
              disabled={!canManage}
              placeholder="e.g. dist, .next, build"
              hint="Leave empty if the service runs dynamically via start command"
              error={fieldErrors.outputDirectory}
              className="font-mono text-xs"
              onChange={(e) => setForm({ ...form, outputDirectory: e.target.value })}
            />
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <Input
              id="deploy-install-cmd"
              label="Install Command"
              value={form.installCommand}
              disabled={!canManage}
              placeholder="e.g. pnpm install --frozen-lockfile"
              error={fieldErrors.installCommand}
              className="font-mono text-xs"
              onChange={(e) => setForm({ ...form, installCommand: e.target.value })}
            />

            <Input
              id="deploy-build-cmd"
              label="Build Command"
              value={form.buildCommand}
              disabled={!canManage}
              placeholder="e.g. pnpm build"
              error={fieldErrors.buildCommand}
              className="font-mono text-xs"
              onChange={(e) => setForm({ ...form, buildCommand: e.target.value })}
            />

            <Input
              id="deploy-start-cmd"
              label="Start Command"
              value={form.startCommand}
              disabled={!canManage}
              placeholder="e.g. node dist/index.js"
              error={fieldErrors.startCommand}
              className="font-mono text-xs"
              onChange={(e) => setForm({ ...form, startCommand: e.target.value })}
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="deploy-build-metadata"
              className="block text-xs font-medium text-zinc-300"
            >
              Build Metadata (JSON object)
            </label>
            <textarea
              id="deploy-build-metadata"
              rows={3}
              value={form.buildMetadataText}
              disabled={!canManage}
              onChange={(e) => setForm({ ...form, buildMetadataText: e.target.value })}
              className="w-full rounded-md border border-border-default bg-canvas px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none focus:ring-1 focus:ring-sky-500/40 disabled:cursor-not-allowed disabled:opacity-60"
            />
            {fieldErrors.buildMetadata ? (
              <p className="text-xs text-rose-400">{fieldErrors.buildMetadata}</p>
            ) : (
              <p className="text-xs text-zinc-500">
                Optional scalar key/value flags (string, number, boolean, or null) for build workers.
              </p>
            )}
          </div>

          {canManage ? (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-3">
              <div className="flex items-center gap-2 text-xs text-zinc-500">
                <Cpu className="h-3.5 w-3.5" />
                <span>
                  {config
                    ? `Last updated ${new Date(config.updatedAt).toLocaleString()}`
                    : 'Not persisted yet'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={onReset} disabled={isSaving}>
                  <RotateCcw className="h-3.5 w-3.5" />
                  Reset
                </Button>
                <Button type="submit" size="sm" isLoading={isSaving}>
                  <Save className="h-3.5 w-3.5" />
                  Save Configuration
                </Button>
              </div>
            </div>
          ) : null}
        </form>
      )}
    </Card>
  );
}

import {
  type CreateEnvironmentVariableInput,
  type CreateProjectEnvironmentInput,
  createEnvironmentVariableSchema,
  createProjectEnvironmentSchema,
  type EnvironmentVariableDTO,
  PROJECT_ENVIRONMENT_TYPES,
  type ProjectDetailDTO,
  type ProjectEnvironmentDTO,
  type ProjectEnvironmentType,
  type UpdateEnvironmentVariableInput,
  type UpdateProjectEnvironmentInput,
  updateEnvironmentVariableSchema,
  updateProjectEnvironmentSchema,
} from '@shipit/shared';
import {
  CheckCircle2,
  Edit3,
  Eye,
  EyeOff,
  GitBranch,
  KeyRound,
  Layers,
  Lock,
  Plus,
  ShieldAlert,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import {
  useCreateEnvironmentVariable,
  useCreateProjectEnvironment,
  useDeleteEnvironmentVariable,
  useDeleteProjectEnvironment,
  useEnvironmentVariables,
  useInitDefaultEnvironments,
  useProjectEnvironments,
  useUpdateEnvironmentVariable,
  useUpdateProjectEnvironment,
} from '../../hooks/useProjects';
import { ApiClientError } from '../../lib/api';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, CardHeader } from '../ui/Card';
import { Input } from '../ui/Input';
import { Modal } from '../ui/Modal';

interface ProjectEnvironmentsPanelProps {
  project: ProjectDetailDTO;
}

const SELECT_CLASSNAME =
  'h-9 w-full rounded-md border border-border-default bg-canvas px-3 text-sm text-zinc-100 focus:border-sky-500 focus:outline-none focus:ring-1 focus:ring-sky-500/40 disabled:cursor-not-allowed disabled:opacity-60';

function getEnvironmentTone(
  type: ProjectEnvironmentType,
): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  switch (type) {
    case 'PRODUCTION':
      return 'success';
    case 'PREVIEW':
      return 'info';
    case 'DEVELOPMENT':
      return 'neutral';
  }
}

export function formatVariableDisplayValue(variable: EnvironmentVariableDTO): string {
  if (variable.isSecret) {
    return variable.maskedValue ?? '••••••••';
  }
  return variable.value ?? '';
}

export function ProjectEnvironmentsPanel({ project }: ProjectEnvironmentsPanelProps) {
  const canManage =
    project.currentUserRole === 'OWNER' || project.currentUserRole === 'ADMIN';

  const environmentsQuery = useProjectEnvironments(project.id);
  const initDefaultsMutation = useInitDefaultEnvironments(project.id);
  const createEnvMutation = useCreateProjectEnvironment(project.id);
  const updateEnvMutation = useUpdateProjectEnvironment(project.id);
  const deleteEnvMutation = useDeleteProjectEnvironment(project.id);

  const [selectedEnvId, setSelectedEnvId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(
    null,
  );

  // Environment modal states
  const [createEnvOpen, setCreateEnvOpen] = useState(false);
  const [editingEnv, setEditingEnv] = useState<ProjectEnvironmentDTO | null>(null);
  const [deletingEnv, setDeletingEnv] = useState<ProjectEnvironmentDTO | null>(null);

  // Variable modal states
  const [createVarOpen, setCreateVarOpen] = useState(false);
  const [editingVar, setEditingVar] = useState<EnvironmentVariableDTO | null>(null);
  const [deletingVar, setDeletingVar] = useState<EnvironmentVariableDTO | null>(null);

  const environments = environmentsQuery.data ?? [];

  useEffect(() => {
    if (environments.length === 0) {
      setSelectedEnvId(null);
      return;
    }
    const stillExists = environments.some((env) => env.id === selectedEnvId);
    if (!stillExists) {
      const preferred = environments.find((env) => env.isDefault) ?? environments[0];
      setSelectedEnvId(preferred?.id ?? null);
    }
  }, [environments, selectedEnvId]);

  const activeEnv = environments.find((env) => env.id === selectedEnvId) ?? null;

  const variablesQuery = useEnvironmentVariables(project.id, activeEnv?.id ?? null);

  function handleInitDefaults() {
    setFeedback(null);
    initDefaultsMutation.mutate(undefined, {
      onSuccess: (created) => {
        if (created.length > 0 && !selectedEnvId) {
          const def = created.find((e) => e.isDefault) ?? created[0];
          if (def) {
            setSelectedEnvId(def.id);
          }
        }
        setFeedback({
          kind: 'success',
          message: 'Default environments (Development, Preview, Production) initialized.',
        });
      },
      onError: (err) => {
        setFeedback({
          kind: 'error',
          message:
            err instanceof ApiClientError
              ? err.message
              : 'Failed to initialize default environments.',
        });
      },
    });
  }

  function handleConfirmDeleteEnv() {
    if (!deletingEnv) return;
    setFeedback(null);
    deleteEnvMutation.mutate(deletingEnv.id, {
      onSuccess: () => {
        setFeedback({
          kind: 'success',
          message: `Deleted environment "${deletingEnv.name}".`,
        });
        setDeletingEnv(null);
      },
      onError: (err) => {
        setFeedback({
          kind: 'error',
          message:
            err instanceof ApiClientError ? err.message : 'Failed to delete environment.',
        });
        setDeletingEnv(null);
      },
    });
  }

  const existingTypes = new Set(environments.map((env) => env.type));
  const availableTypes = PROJECT_ENVIRONMENT_TYPES.filter((type) => !existingTypes.has(type));

  return (
    <>
      <EnvironmentsCardView
        project={project}
        canManage={canManage}
        environments={environments}
        activeEnv={activeEnv}
        onSelectEnv={setSelectedEnvId}
        environmentsLoading={environmentsQuery.isLoading}
        environmentsError={environmentsQuery.isError}
        environmentsErrorMessage={
          environmentsQuery.error instanceof ApiClientError
            ? environmentsQuery.error.message
            : 'Unable to load project environments.'
        }
        onRetryEnvironments={() => void environmentsQuery.refetch()}
        variables={variablesQuery.data ?? []}
        variablesLoading={variablesQuery.isLoading}
        variablesError={variablesQuery.isError}
        variablesErrorMessage={
          variablesQuery.error instanceof ApiClientError
            ? variablesQuery.error.message
            : 'Unable to load environment variables.'
        }
        onRetryVariables={() => void variablesQuery.refetch()}
        feedback={feedback}
        availableTypes={availableTypes}
        isInitializingDefaults={initDefaultsMutation.isPending}
        onInitDefaults={handleInitDefaults}
        onOpenCreateEnv={() => setCreateEnvOpen(true)}
        onOpenEditEnv={(env) => setEditingEnv(env)}
        onOpenDeleteEnv={(env) => setDeletingEnv(env)}
        onOpenCreateVar={() => setCreateVarOpen(true)}
        onOpenEditVar={(variable) => setEditingVar(variable)}
        onOpenDeleteVar={(variable) => setDeletingVar(variable)}
      />

      {/* Create Environment Modal */}
      <EnvironmentFormModal
        mode="create"
        open={createEnvOpen}
        availableTypes={availableTypes}
        initialEnvironment={null}
        isSubmitting={createEnvMutation.isPending}
        error={createEnvMutation.error}
        onClose={() => {
          createEnvMutation.reset();
          setCreateEnvOpen(false);
        }}
        onCreate={(input) => {
          createEnvMutation.mutate(input, {
            onSuccess: (created) => {
              setSelectedEnvId(created.id);
              setCreateEnvOpen(false);
              setFeedback({
                kind: 'success',
                message: `Created environment "${created.name}".`,
              });
            },
          });
        }}
      />

      {/* Edit Environment Modal */}
      <EnvironmentFormModal
        mode="edit"
        open={Boolean(editingEnv)}
        availableTypes={PROJECT_ENVIRONMENT_TYPES}
        initialEnvironment={editingEnv}
        isSubmitting={updateEnvMutation.isPending}
        error={updateEnvMutation.error}
        onClose={() => {
          updateEnvMutation.reset();
          setEditingEnv(null);
        }}
        onUpdate={(environmentId, input) => {
          updateEnvMutation.mutate(
            { environmentId, input },
            {
              onSuccess: (updated) => {
                setEditingEnv(null);
                setFeedback({
                  kind: 'success',
                  message: `Updated environment "${updated.name}".`,
                });
              },
            },
          );
        }}
      />

      {/* Delete Environment Confirmation Modal */}
      <Modal
        open={Boolean(deletingEnv)}
        onClose={() => setDeletingEnv(null)}
        title="Delete Environment"
        description="This permanently deletes the environment and all encrypted variables inside it."
      >
        <div className="space-y-4">
          <p className="text-xs text-zinc-300">
            Are you sure you want to delete{' '}
            <span className="font-semibold text-zinc-100">{deletingEnv?.name}</span> (
            <span className="font-mono text-zinc-200">{deletingEnv?.type}</span>)? This action
            cannot be undone.
          </p>
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setDeletingEnv(null)}
              disabled={deleteEnvMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              isLoading={deleteEnvMutation.isPending}
              onClick={handleConfirmDeleteEnv}
            >
              Delete Environment
            </Button>
          </div>
        </div>
      </Modal>

      {/* Variable Modals scoped to activeEnv */}
      {activeEnv ? (
        <EnvironmentVariableModals
          projectId={project.id}
          environment={activeEnv}
          createOpen={createVarOpen}
          editingVar={editingVar}
          deletingVar={deletingVar}
          onCloseCreate={() => setCreateVarOpen(false)}
          onCloseEdit={() => setEditingVar(null)}
          onCloseDelete={() => setDeletingVar(null)}
          onSuccessFeedback={(message) => setFeedback({ kind: 'success', message })}
          onErrorFeedback={(message) => setFeedback({ kind: 'error', message })}
        />
      ) : null}
    </>
  );
}

interface EnvironmentsCardViewProps {
  project: ProjectDetailDTO;
  canManage: boolean;
  environments: ProjectEnvironmentDTO[];
  activeEnv: ProjectEnvironmentDTO | null;
  onSelectEnv: (environmentId: string) => void;
  environmentsLoading: boolean;
  environmentsError: boolean;
  environmentsErrorMessage: string;
  onRetryEnvironments: () => void;
  variables: EnvironmentVariableDTO[];
  variablesLoading: boolean;
  variablesError: boolean;
  variablesErrorMessage: string;
  onRetryVariables: () => void;
  feedback: { kind: 'success' | 'error'; message: string } | null;
  availableTypes: readonly ProjectEnvironmentType[];
  isInitializingDefaults: boolean;
  onInitDefaults: () => void;
  onOpenCreateEnv: () => void;
  onOpenEditEnv: (env: ProjectEnvironmentDTO) => void;
  onOpenDeleteEnv: (env: ProjectEnvironmentDTO) => void;
  onOpenCreateVar: () => void;
  onOpenEditVar: (variable: EnvironmentVariableDTO) => void;
  onOpenDeleteVar: (variable: EnvironmentVariableDTO) => void;
}

export function EnvironmentsCardView({
  project: _project,
  canManage,
  environments,
  activeEnv,
  onSelectEnv,
  environmentsLoading,
  environmentsError,
  environmentsErrorMessage,
  onRetryEnvironments,
  variables,
  variablesLoading,
  variablesError,
  variablesErrorMessage,
  onRetryVariables,
  feedback,
  availableTypes,
  isInitializingDefaults,
  onInitDefaults,
  onOpenCreateEnv,
  onOpenEditEnv,
  onOpenDeleteEnv,
  onOpenCreateVar,
  onOpenEditVar,
  onOpenDeleteVar,
}: EnvironmentsCardViewProps) {
  return (
    <Card>
      <CardHeader
        title="Environments & Encrypted Variables"
        description="Scope deployment overrides and encrypted environment variables across Development, Preview, and Production."
        action={
          canManage ? (
            <div className="flex flex-wrap items-center gap-2">
              {environments.length < PROJECT_ENVIRONMENT_TYPES.length ? (
                <Button
                  variant="secondary"
                  size="sm"
                  isLoading={isInitializingDefaults}
                  onClick={onInitDefaults}
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  Initialize Defaults
                </Button>
              ) : null}
              {availableTypes.length > 0 ? (
                <Button size="sm" onClick={onOpenCreateEnv}>
                  <Plus className="h-3.5 w-3.5" />
                  New Environment
                </Button>
              ) : null}
            </div>
          ) : null
        }
      />

      {feedback ? (
        <div
          className={`mb-4 flex items-start gap-2 rounded-md border px-3.5 py-2.5 text-xs ${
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

      {!canManage ? (
        <div className="mb-4 flex items-center gap-2 rounded-md border border-border-default bg-surface-elevated/70 px-3 py-2 text-xs text-zinc-400">
          <Lock className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
          <span>
            Secret values remain masked. Only Owners and Admins can manage environments and
            variables.
          </span>
        </div>
      ) : null}

      {environmentsLoading ? (
        <div className="space-y-3">
          <div className="h-10 animate-pulse rounded-md bg-surface-elevated" />
          <div className="h-32 animate-pulse rounded-md bg-surface-elevated" />
        </div>
      ) : environmentsError ? (
        <div className="flex items-start justify-between gap-3 rounded-md border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
          <div className="flex items-start gap-2">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>{environmentsErrorMessage}</span>
          </div>
          <Button variant="secondary" size="sm" onClick={onRetryEnvironments}>
            Retry
          </Button>
        </div>
      ) : environments.length === 0 ? (
        <div className="rounded-md border border-dashed border-border-default bg-canvas/50 px-5 py-8 text-center">
          <Layers className="mx-auto mb-2 h-6 w-6 text-zinc-500" />
          <p className="text-sm font-medium text-zinc-200">No deployment environments configured</p>
          <p className="mt-1 text-xs text-zinc-400">
            Initialize Development, Preview, and Production environments or create a single
            environment to begin managing variables.
          </p>
          {canManage ? (
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                isLoading={isInitializingDefaults}
                onClick={onInitDefaults}
              >
                <Sparkles className="h-3.5 w-3.5" />
                Initialize Default Environments
              </Button>
              <Button size="sm" onClick={onOpenCreateEnv}>
                <Plus className="h-3.5 w-3.5" />
                Create Environment
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="space-y-5">
          {/* Environment selector tabs */}
          <div
            role="tablist"
            aria-label="Project environments"
            className="flex flex-wrap gap-2 border-b border-border-subtle pb-3"
          >
            {environments.map((env) => {
              const isSelected = env.id === activeEnv?.id;
              return (
                <button
                  key={env.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => onSelectEnv(env.id)}
                  className={`inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                    isSelected
                      ? 'border-sky-500/60 bg-sky-500/15 text-sky-100'
                      : 'border-border-default bg-canvas text-zinc-400 hover:border-border-strong hover:text-zinc-200'
                  }`}
                >
                  <span>{env.name}</span>
                  <span className="font-mono text-[11px] text-zinc-500">({env.variableCount})</span>
                  {env.isDefault ? (
                    <Badge tone="info" className="py-0 text-[10px]">
                      Default
                    </Badge>
                  ) : null}
                </button>
              );
            })}
          </div>

          {/* Active environment summary + actions */}
          {activeEnv ? (
            <div className="space-y-4">
              <div className="flex flex-col justify-between gap-3 rounded-md border border-border-default bg-canvas/60 p-3.5 sm:flex-row sm:items-start">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-zinc-100">{activeEnv.name}</span>
                    <Badge tone={getEnvironmentTone(activeEnv.type)}>{activeEnv.type}</Badge>
                    <Badge tone={activeEnv.autoDeploy ? 'success' : 'neutral'}>
                      {activeEnv.autoDeploy ? 'Auto-deploy On' : 'Manual Deploy'}
                    </Badge>
                    {activeEnv.branch ? (
                      <Badge tone="neutral" className="font-mono">
                        <GitBranch className="mr-1 h-3 w-3" />
                        {activeEnv.branch}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-400">
                    <span className="font-mono text-zinc-500">slug: {activeEnv.slug}</span>
                    {activeEnv.description ? <span>{activeEnv.description}</span> : null}
                  </div>
                  {Object.keys(activeEnv.deploymentConfigOverrides).length > 0 ? (
                    <div className="pt-1 font-mono text-[11px] text-zinc-400">
                      Overrides:{' '}
                      {Object.entries(activeEnv.deploymentConfigOverrides)
                        .map(([k, v]) => `${k}=${String(v)}`)
                        .join(' · ')}
                    </div>
                  ) : null}
                </div>

                {canManage ? (
                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => onOpenEditEnv(activeEnv)}
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                      Edit
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={() => onOpenDeleteEnv(activeEnv)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Delete
                    </Button>
                  </div>
                ) : null}
              </div>

              {/* Environment variables list */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
                      Environment Variables
                    </h3>
                    <p className="text-xs text-zinc-500">
                      Secret variables are encrypted at rest (AES-256-GCM) and masked after creation.
                    </p>
                  </div>
                  {canManage ? (
                    <Button size="sm" onClick={onOpenCreateVar}>
                      <Plus className="h-3.5 w-3.5" />
                      Add Variable
                    </Button>
                  ) : null}
                </div>

                {variablesLoading ? (
                  <div className="h-24 animate-pulse rounded-md bg-surface-elevated" />
                ) : variablesError ? (
                  <div className="flex items-start justify-between gap-3 rounded-md border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
                    <span>{variablesErrorMessage}</span>
                    <Button variant="secondary" size="sm" onClick={onRetryVariables}>
                      Retry
                    </Button>
                  </div>
                ) : variables.length === 0 ? (
                  <div className="rounded-md border border-border-default bg-canvas/40 px-4 py-6 text-center text-xs text-zinc-400">
                    <KeyRound className="mx-auto mb-1.5 h-5 w-5 text-zinc-500" />
                    No environment variables defined for{' '}
                    <span className="font-mono text-zinc-200">{activeEnv.slug}</span> yet.
                  </div>
                ) : (
                  <div className="overflow-x-auto rounded-md border border-border-default">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead className="border-b border-border-default bg-surface-elevated/80 text-[11px] uppercase tracking-wider text-zinc-400">
                        <tr>
                          <th className="px-3.5 py-2 font-medium">Key</th>
                          <th className="px-3.5 py-2 font-medium">Visibility</th>
                          <th className="px-3.5 py-2 font-medium">Value</th>
                          {canManage ? (
                            <th className="px-3.5 py-2 text-right font-medium">Actions</th>
                          ) : null}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-subtle bg-canvas/50">
                        {variables.map((variable) => (
                          <tr key={variable.id} className="hover:bg-surface-elevated/40">
                            <td className="px-3.5 py-2.5 font-mono font-medium text-zinc-100">
                              {variable.key}
                            </td>
                            <td className="px-3.5 py-2.5">
                              {variable.isSecret ? (
                                <Badge tone="warning">
                                  <EyeOff className="mr-1 h-3 w-3" />
                                  Secret
                                </Badge>
                              ) : (
                                <Badge tone="neutral">
                                  <Eye className="mr-1 h-3 w-3" />
                                  Plaintext
                                </Badge>
                              )}
                            </td>
                            <td className="max-w-xs truncate px-3.5 py-2.5 font-mono text-zinc-300">
                              {formatVariableDisplayValue(variable)}
                            </td>
                            {canManage ? (
                              <td className="px-3.5 py-2.5 text-right">
                                <div className="inline-flex items-center gap-1.5">
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => onOpenEditVar(variable)}
                                  >
                                    Edit
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="text-rose-400 hover:bg-rose-500/10 hover:text-rose-300"
                                    onClick={() => onOpenDeleteVar(variable)}
                                  >
                                    Delete
                                  </Button>
                                </div>
                              </td>
                            ) : null}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </Card>
  );
}

interface EnvironmentFormModalProps {
  mode: 'create' | 'edit';
  open: boolean;
  availableTypes: readonly ProjectEnvironmentType[];
  initialEnvironment: ProjectEnvironmentDTO | null;
  isSubmitting: boolean;
  error: unknown;
  onClose: () => void;
  onCreate?: (input: CreateProjectEnvironmentInput) => void;
  onUpdate?: (environmentId: string, input: UpdateProjectEnvironmentInput) => void;
}

function EnvironmentFormModal({
  mode,
  open,
  availableTypes,
  initialEnvironment,
  isSubmitting,
  error,
  onClose,
  onCreate,
  onUpdate,
}: EnvironmentFormModalProps) {
  const [type, setType] = useState<ProjectEnvironmentType>('PREVIEW');
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [branch, setBranch] = useState('');
  const [description, setDescription] = useState('');
  const [autoDeploy, setAutoDeploy] = useState(false);
  const [isDefault, setIsDefault] = useState(false);
  const [buildCommandOverride, setBuildCommandOverride] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!open) return;
    setFieldErrors({});
    if (mode === 'edit' && initialEnvironment) {
      setType(initialEnvironment.type);
      setName(initialEnvironment.name);
      setSlug(initialEnvironment.slug);
      setBranch(initialEnvironment.branch ?? '');
      setDescription(initialEnvironment.description ?? '');
      setAutoDeploy(initialEnvironment.autoDeploy);
      setIsDefault(initialEnvironment.isDefault);
      setBuildCommandOverride(initialEnvironment.deploymentConfigOverrides.buildCommand ?? '');
    } else {
      const firstType = availableTypes[0] ?? 'PREVIEW';
      setType(firstType);
      setName(firstType.charAt(0) + firstType.slice(1).toLowerCase());
      setSlug(firstType.toLowerCase());
      setBranch(firstType === 'PRODUCTION' ? 'main' : '');
      setDescription('');
      setAutoDeploy(firstType !== 'DEVELOPMENT');
      setIsDefault(false);
      setBuildCommandOverride('');
    }
  }, [open, mode, initialEnvironment, availableTypes]);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});

    const normalizedBuildOverride =
      buildCommandOverride.trim() === '' ? null : buildCommandOverride.trim();

    if (mode === 'create' && onCreate) {
      const candidate = {
        type,
        name: name.trim(),
        slug: slug.trim() === '' ? undefined : slug.trim().toLowerCase(),
        branch: branch.trim() === '' ? null : branch.trim(),
        description: description.trim() === '' ? null : description.trim(),
        autoDeploy,
        isDefault,
        deploymentConfigOverrides:
          normalizedBuildOverride !== null ? { buildCommand: normalizedBuildOverride } : {},
      };
      const parsed = createProjectEnvironmentSchema.safeParse(candidate);
      if (!parsed.success) {
        const nextErrors: Record<string, string> = {};
        for (const issue of parsed.error.issues) {
          const key = String(issue.path[0] ?? 'form');
          if (!nextErrors[key]) nextErrors[key] = issue.message;
        }
        setFieldErrors(nextErrors);
        return;
      }
      onCreate(parsed.data);
      return;
    }

    if (mode === 'edit' && initialEnvironment && onUpdate) {
      const candidate: UpdateProjectEnvironmentInput = {
        name: name.trim(),
        branch: branch.trim() === '' ? null : branch.trim(),
        description: description.trim() === '' ? null : description.trim(),
        autoDeploy,
        isDefault,
        deploymentConfigOverrides: {
          ...initialEnvironment.deploymentConfigOverrides,
          buildCommand: normalizedBuildOverride,
        },
      };
      const parsed = updateProjectEnvironmentSchema.safeParse(candidate);
      if (!parsed.success) {
        const nextErrors: Record<string, string> = {};
        for (const issue of parsed.error.issues) {
          const key = String(issue.path[0] ?? 'form');
          if (!nextErrors[key]) nextErrors[key] = issue.message;
        }
        setFieldErrors(nextErrors);
        return;
      }
      onUpdate(initialEnvironment.id, parsed.data);
    }
  }

  const serverError =
    error instanceof ApiClientError
      ? error.message
      : error
        ? 'Failed to save environment.'
        : null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={mode === 'create' ? 'Create Environment' : `Edit ${initialEnvironment?.name ?? ''}`}
      description={
        mode === 'create'
          ? 'Configure a project-scoped environment and optional branch/command overrides.'
          : 'Update environment metadata, auto-deploy behavior, or command overrides.'
      }
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {serverError || fieldErrors.form ? (
          <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {fieldErrors.form ?? serverError}
          </div>
        ) : null}

        {mode === 'create' ? (
          <div className="space-y-1.5">
            <label htmlFor="env-type" className="block text-xs font-medium text-zinc-300">
              Environment Type
            </label>
            <select
              id="env-type"
              value={type}
              onChange={(e) => {
                const nextType = e.target.value as ProjectEnvironmentType;
                setType(nextType);
                setName(nextType.charAt(0) + nextType.slice(1).toLowerCase());
                setSlug(nextType.toLowerCase());
              }}
              className={SELECT_CLASSNAME}
            >
              {availableTypes.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Input
            id="env-name"
            label="Display Name"
            value={name}
            error={fieldErrors.name}
            onChange={(e) => setName(e.target.value)}
            required
          />
          {mode === 'create' ? (
            <Input
              id="env-slug"
              label="Slug"
              value={slug}
              error={fieldErrors.slug}
              className="font-mono text-xs"
              onChange={(e) => setSlug(e.target.value)}
            />
          ) : null}
        </div>

        <Input
          id="env-branch"
          label="Tracked Branch"
          value={branch}
          placeholder="e.g. main, staging"
          error={fieldErrors.branch}
          className="font-mono text-xs"
          onChange={(e) => setBranch(e.target.value)}
        />

        <Input
          id="env-description"
          label="Description"
          value={description}
          placeholder="Optional description"
          error={fieldErrors.description}
          onChange={(e) => setDescription(e.target.value)}
        />

        <Input
          id="env-build-override"
          label="Build Command Override"
          value={buildCommandOverride}
          placeholder="Optional environment-specific build command"
          error={fieldErrors.deploymentConfigOverrides}
          className="font-mono text-xs"
          onChange={(e) => setBuildCommandOverride(e.target.value)}
        />

        <div className="flex flex-col gap-2 text-xs text-zinc-300">
          <label className="inline-flex items-center gap-2">
            <input
              type="checkbox"
              checked={autoDeploy}
              onChange={(e) => setAutoDeploy(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-border-default bg-canvas text-sky-500"
            />
            <span>Enable auto-deploy for pushes to this environment&apos;s branch</span>
          </label>
          <label className="inline-flex items-center gap-2">
            <input
              type="checkbox"
              checked={isDefault}
              onChange={(e) => setIsDefault(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-border-default bg-canvas text-sky-500"
            />
            <span>Set as default project environment</span>
          </label>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={isSubmitting}>
            Cancel
          </Button>
          <Button type="submit" size="sm" isLoading={isSubmitting}>
            {mode === 'create' ? 'Create Environment' : 'Save Changes'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

interface EnvironmentVariableModalsProps {
  projectId: string;
  environment: ProjectEnvironmentDTO;
  createOpen: boolean;
  editingVar: EnvironmentVariableDTO | null;
  deletingVar: EnvironmentVariableDTO | null;
  onCloseCreate: () => void;
  onCloseEdit: () => void;
  onCloseDelete: () => void;
  onSuccessFeedback: (message: string) => void;
  onErrorFeedback: (message: string) => void;
}

function EnvironmentVariableModals({
  projectId,
  environment,
  createOpen,
  editingVar,
  deletingVar,
  onCloseCreate,
  onCloseEdit,
  onCloseDelete,
  onSuccessFeedback,
  onErrorFeedback,
}: EnvironmentVariableModalsProps) {
  const createMutation = useCreateEnvironmentVariable(projectId, environment.id);
  const updateMutation = useUpdateEnvironmentVariable(projectId, environment.id);
  const deleteMutation = useDeleteEnvironmentVariable(projectId, environment.id);

  // Create form state
  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');
  const [newIsSecret, setNewIsSecret] = useState(true);
  const [createErrors, setCreateErrors] = useState<Record<string, string>>({});

  // Edit form state
  const [editKey, setEditKey] = useState('');
  const [editValue, setEditValue] = useState('');
  const [editIsSecret, setEditIsSecret] = useState(true);
  const [editErrors, setEditErrors] = useState<Record<string, string>>({});

  const { reset: resetCreateMutation } = createMutation;
  const { reset: resetUpdateMutation } = updateMutation;

  useEffect(() => {
    if (createOpen) {
      setNewKey('');
      setNewValue('');
      setNewIsSecret(true);
      setCreateErrors({});
      resetCreateMutation();
    }
  }, [createOpen, resetCreateMutation]);

  useEffect(() => {
    if (editingVar) {
      setEditKey(editingVar.key);
      setEditValue(editingVar.isSecret ? '' : (editingVar.value ?? ''));
      setEditIsSecret(editingVar.isSecret);
      setEditErrors({});
      resetUpdateMutation();
    }
  }, [editingVar, resetUpdateMutation]);

  function handleCreateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCreateErrors({});

    const candidate: CreateEnvironmentVariableInput = {
      key: newKey.trim(),
      value: newValue,
      isSecret: newIsSecret,
    };

    const parsed = createEnvironmentVariableSchema.safeParse(candidate);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const k = String(issue.path[0] ?? 'form');
        if (!next[k]) next[k] = issue.message;
      }
      setCreateErrors(next);
      return;
    }

    createMutation.mutate(parsed.data, {
      onSuccess: (created) => {
        setNewValue('');
        onCloseCreate();
        onSuccessFeedback(`Added variable "${created.key}" to ${environment.name}.`);
      },
    });
  }

  function handleEditSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingVar) return;
    setEditErrors({});

    const candidate: UpdateEnvironmentVariableInput = {};
    if (editKey.trim() !== editingVar.key) {
      candidate.key = editKey.trim();
    }
    if (editIsSecret !== editingVar.isSecret) {
      candidate.isSecret = editIsSecret;
    }

    if (editingVar.isSecret) {
      if (editValue.length > 0) {
        candidate.value = editValue;
      } else if (!editIsSecret) {
        setEditErrors({
          value: 'Converting a secret variable to plaintext requires providing a new value.',
        });
        return;
      }
    } else if (editValue !== (editingVar.value ?? '')) {
      candidate.value = editValue;
    }

    const parsed = updateEnvironmentVariableSchema.safeParse(candidate);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const k = String(issue.path[0] ?? 'form');
        if (!next[k]) next[k] = issue.message;
      }
      setEditErrors(next);
      return;
    }

    updateMutation.mutate(
      { variableId: editingVar.id, input: parsed.data },
      {
        onSuccess: (updated) => {
          setEditValue('');
          onCloseEdit();
          onSuccessFeedback(`Updated variable "${updated.key}".`);
        },
      },
    );
  }

  function handleConfirmDeleteVar() {
    if (!deletingVar) return;
    deleteMutation.mutate(deletingVar.id, {
      onSuccess: () => {
        const removedKey = deletingVar.key;
        onCloseDelete();
        onSuccessFeedback(`Deleted variable "${removedKey}".`);
      },
      onError: (err) => {
        onCloseDelete();
        onErrorFeedback(
          err instanceof ApiClientError ? err.message : 'Failed to delete environment variable.',
        );
      },
    });
  }

  return (
    <>
      {/* Create Variable Modal */}
      <Modal
        open={createOpen}
        onClose={onCloseCreate}
        title={`Add Variable (${environment.name})`}
        description="Secret values are encrypted immediately and never returned again in plaintext."
      >
        <form onSubmit={handleCreateSubmit} className="space-y-4">
          {createErrors.form || createMutation.error ? (
            <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {createErrors.form ??
                (createMutation.error instanceof ApiClientError
                  ? createMutation.error.message
                  : 'Failed to create environment variable.')}
            </div>
          ) : null}

          <Input
            id="var-create-key"
            label="Key"
            value={newKey}
            placeholder="e.g. API_SECRET_KEY"
            hint="Uppercase letters, digits, and underscores only (SHIPIT_* and runtime keys reserved)."
            error={createErrors.key}
            className="font-mono text-xs"
            onChange={(e) => setNewKey(e.target.value.toUpperCase())}
            required
          />

          <div className="space-y-1.5">
            <label htmlFor="var-create-value" className="block text-xs font-medium text-zinc-300">
              Value
            </label>
            <textarea
              id="var-create-value"
              rows={3}
              value={newValue}
              onChange={(e) => setNewValue(e.target.value)}
              placeholder={newIsSecret ? 'Enter secret value...' : 'Enter plaintext value...'}
              className="w-full rounded-md border border-border-default bg-canvas px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none focus:ring-1 focus:ring-sky-500/40"
              required
            />
            {createErrors.value ? (
              <p className="text-xs text-rose-400">{createErrors.value}</p>
            ) : null}
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-zinc-300">
            <input
              type="checkbox"
              checked={newIsSecret}
              onChange={(e) => setNewIsSecret(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-border-default bg-canvas text-sky-500"
            />
            <span>Encrypt and mask as a Secret variable (recommended)</span>
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onCloseCreate}
              disabled={createMutation.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" isLoading={createMutation.isPending}>
              Save Variable
            </Button>
          </div>
        </form>
      </Modal>

      {/* Edit Variable Modal */}
      <Modal
        open={Boolean(editingVar)}
        onClose={onCloseEdit}
        title={`Edit Variable (${editingVar?.key ?? ''})`}
        description={
          editingVar?.isSecret
            ? 'Leave value blank to keep the existing encrypted secret unchanged.'
            : 'Update the variable key, value, or secret visibility.'
        }
      >
        <form onSubmit={handleEditSubmit} className="space-y-4">
          {editErrors.form || updateMutation.error ? (
            <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {editErrors.form ??
                (updateMutation.error instanceof ApiClientError
                  ? updateMutation.error.message
                  : 'Failed to update environment variable.')}
            </div>
          ) : null}

          <Input
            id="var-edit-key"
            label="Key"
            value={editKey}
            error={editErrors.key}
            className="font-mono text-xs"
            onChange={(e) => setEditKey(e.target.value.toUpperCase())}
            required
          />

          <div className="space-y-1.5">
            <label htmlFor="var-edit-value" className="block text-xs font-medium text-zinc-300">
              {editingVar?.isSecret ? 'New Value (optional)' : 'Value'}
            </label>
            <textarea
              id="var-edit-value"
              rows={3}
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              placeholder={
                editingVar?.isSecret
                  ? '•••••••• (leave blank to preserve current secret)'
                  : 'Enter value...'
              }
              className="w-full rounded-md border border-border-default bg-canvas px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none focus:ring-1 focus:ring-sky-500/40"
            />
            {editErrors.value ? <p className="text-xs text-rose-400">{editErrors.value}</p> : null}
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-zinc-300">
            <input
              type="checkbox"
              checked={editIsSecret}
              onChange={(e) => setEditIsSecret(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-border-default bg-canvas text-sky-500"
            />
            <span>Mask as Secret variable</span>
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onCloseEdit}
              disabled={updateMutation.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" isLoading={updateMutation.isPending}>
              Save Changes
            </Button>
          </div>
        </form>
      </Modal>

      {/* Delete Variable Confirmation Modal */}
      <Modal
        open={Boolean(deletingVar)}
        onClose={onCloseDelete}
        title="Delete Variable"
        description="This permanently removes the variable from this environment."
      >
        <div className="space-y-4">
          <p className="text-xs text-zinc-300">
            Are you sure you want to delete{' '}
            <span className="font-mono font-semibold text-zinc-100">{deletingVar?.key}</span> from{' '}
            <span className="font-semibold text-zinc-100">{environment.name}</span>?
          </p>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onCloseDelete}
              disabled={deleteMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              isLoading={deleteMutation.isPending}
              onClick={handleConfirmDeleteVar}
            >
              Delete Variable
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}

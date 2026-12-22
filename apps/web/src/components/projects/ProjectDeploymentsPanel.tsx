import {
  type CreateProjectDeploymentInput,
  createProjectDeploymentSchema,
  type DeploymentArtifactState,
  DEPLOYMENT_STATUSES,
  type DeploymentDTO,
  type DeploymentEventDTO,
  type DeploymentStatus,
  type PaginationMeta,
  type ProjectDetailDTO,
  type ProjectEnvironmentDTO,
} from '@shipit/shared';
import {
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  GitBranch,
  GitCommit,
  Info,
  Lock,
  Package,
  Rocket,
  ShieldAlert,
  User,
  XCircle,
} from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import {
  isNonTerminalDeploymentStatus,
  useCancelProjectDeployment,
  useCreateProjectDeployment,
  useDownloadDeploymentArtifact,
  useProjectDeploymentDetail,
  useProjectDeploymentEvents,
  useProjectDeployments,
  useProjectEnvironments,
  useProjectGitHubRepository,
} from '../../hooks/useProjects';
import { ApiClientError } from '../../lib/api';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, CardHeader } from '../ui/Card';
import { Input } from '../ui/Input';
import { Modal } from '../ui/Modal';

interface ProjectDeploymentsPanelProps {
  project: ProjectDetailDTO;
}

const SELECT_CLASSNAME =
  'h-9 rounded-md border border-border-default bg-canvas px-3 text-xs text-zinc-100 focus:border-sky-500 focus:outline-none focus:ring-1 focus:ring-sky-500/40 disabled:cursor-not-allowed disabled:opacity-60';

export function formatShortSha(sha: string): string {
  return sha.slice(0, 8);
}

function getDeploymentStatusBadge(status: DeploymentStatus): {
  tone: 'info' | 'neutral' | 'success' | 'warning' | 'danger';
  label: string;
} {
  switch (status) {
    case 'QUEUED':
      return { tone: 'neutral', label: 'QUEUED' };
    case 'CLAIMED':
      return { tone: 'info', label: 'CLAIMED' };
    case 'RUNNING':
      return { tone: 'info', label: 'RUNNING' };
    case 'CANCELLING':
      return { tone: 'warning', label: 'CANCELLING' };
    case 'SUCCEEDED':
      return { tone: 'success', label: 'SUCCEEDED' };
    case 'FAILED':
      return { tone: 'danger', label: 'FAILED' };
    case 'CANCELLED':
      return { tone: 'neutral', label: 'CANCELLED' };
  }
}

function isCancellableStatus(status: DeploymentStatus): boolean {
  return status === 'QUEUED' || status === 'CLAIMED' || status === 'RUNNING';
}

function getArtifactStateBadge(state: DeploymentArtifactState): {
  tone: 'info' | 'neutral' | 'success' | 'warning' | 'danger';
  label: string;
} {
  switch (state) {
    case 'AVAILABLE':
      return { tone: 'success', label: 'AVAILABLE' };
    case 'UPLOADING':
      return { tone: 'info', label: 'UPLOADING' };
    case 'FAILED':
      return { tone: 'danger', label: 'FAILED' };
    case 'EXPIRED':
      return { tone: 'warning', label: 'EXPIRED' };
    case 'DELETED':
      return { tone: 'neutral', label: 'DELETED' };
  }
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB (${bytes} B)`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB (${bytes} B)`;
}

export function ProjectDeploymentsPanel({ project }: ProjectDeploymentsPanelProps) {
  const canManage = project.currentUserRole === 'OWNER' || project.currentUserRole === 'ADMIN';

  const [page, setPage] = useState(1);
  const [environmentFilter, setEnvironmentFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<DeploymentStatus | ''>('');
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(
    null,
  );

  // Modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [detailDeploymentId, setDetailDeploymentId] = useState<string | null>(null);
  const [cancellingDeployment, setCancellingDeployment] = useState<DeploymentDTO | null>(null);
  const [cancelReason, setCancelReason] = useState('');

  const environmentsQuery = useProjectEnvironments(project.id);
  const repositoryQuery = useProjectGitHubRepository(project.id);
  const deploymentsQuery = useProjectDeployments(project.id, {
    page,
    limit: 10,
    environmentId: environmentFilter || undefined,
    status: statusFilter || undefined,
  });
  const detailQuery = useProjectDeploymentDetail(project.id, detailDeploymentId);
  const eventsQuery = useProjectDeploymentEvents(
    project.id,
    detailDeploymentId,
    { page: 1, limit: 50 },
    isNonTerminalDeploymentStatus(detailQuery.data?.status),
  );

  const createMutation = useCreateProjectDeployment(project.id);
  const cancelMutation = useCancelProjectDeployment(project.id);
  const downloadArtifactMutation = useDownloadDeploymentArtifact(project.id);
  const [artifactDownloadError, setArtifactDownloadError] = useState<string | null>(null);

  const environments = environmentsQuery.data ?? [];
  const selectedRepo = repositoryQuery.data?.repository ?? null;
  const canQueueDeployment =
    canManage && environments.length > 0 && selectedRepo?.syncStatus === 'ACTIVE';

  function handleEnvironmentFilterChange(nextEnvId: string) {
    setEnvironmentFilter(nextEnvId);
    setPage(1);
  }

  function handleStatusFilterChange(nextStatus: DeploymentStatus | '') {
    setStatusFilter(nextStatus);
    setPage(1);
  }

  function handleConfirmCancel() {
    if (!cancellingDeployment) return;
    setFeedback(null);
    const trimmedReason = cancelReason.trim();
    cancelMutation.mutate(
      {
        deploymentId: cancellingDeployment.id,
        input: trimmedReason.length > 0 ? { reason: trimmedReason } : {},
      },
      {
        onSuccess: (updated) => {
          setCancellingDeployment(null);
          setCancelReason('');
          setFeedback({
            kind: 'success',
            message:
              updated.status === 'CANCELLING'
                ? `Cancellation requested for ${formatShortSha(updated.commitSha)} (${updated.environmentName}).`
                : `Deployment ${formatShortSha(updated.commitSha)} (${updated.environmentName}) cancelled.`,
          });
        },
        onError: (err) => {
          setCancellingDeployment(null);
          setFeedback({
            kind: 'error',
            message:
              err instanceof ApiClientError ? err.message : 'Failed to cancel deployment.',
          });
        },
      },
    );
  }

  return (
    <>
      <DeploymentsCardView
        canManage={canManage}
        canQueueDeployment={canQueueDeployment}
        hasEnvironments={environments.length > 0}
        selectedRepositoryStatus={selectedRepo?.syncStatus ?? null}
        environments={environments}
        deployments={deploymentsQuery.data?.items ?? []}
        pagination={deploymentsQuery.data?.pagination ?? null}
        isLoading={deploymentsQuery.isLoading}
        isError={deploymentsQuery.isError}
        errorMessage={
          deploymentsQuery.error instanceof ApiClientError
            ? deploymentsQuery.error.message
            : 'Unable to load deployment history.'
        }
        onRetry={() => void deploymentsQuery.refetch()}
        environmentFilter={environmentFilter}
        statusFilter={statusFilter}
        onEnvironmentFilterChange={handleEnvironmentFilterChange}
        onStatusFilterChange={handleStatusFilterChange}
        onPageChange={setPage}
        feedback={feedback}
        onOpenCreate={() => setCreateOpen(true)}
        onOpenDetail={(deployment) => {
          setArtifactDownloadError(null);
          downloadArtifactMutation.reset();
          setDetailDeploymentId(deployment.id);
        }}
        onOpenCancel={(deployment) => {
          setCancelReason('');
          cancelMutation.reset();
          setCancellingDeployment(deployment);
        }}
      />

      <CreateDeploymentModal
        open={createOpen}
        environments={environments}
        defaultBranch={selectedRepo?.defaultBranch ?? project.defaultBranch}
        isSubmitting={createMutation.isPending}
        error={createMutation.error}
        onClose={() => {
          createMutation.reset();
          setCreateOpen(false);
        }}
        onCreate={(input) => {
          setFeedback(null);
          createMutation.mutate(input, {
            onSuccess: (created) => {
              setCreateOpen(false);
              setFeedback({
                kind: 'success',
                message: `Queued deployment for ${created.environmentName} at ${created.gitRef} (${formatShortSha(created.commitSha)}).`,
              });
            },
          });
        }}
      />

      {/* Deployment Snapshot Detail Modal */}
      <Modal
        open={Boolean(detailDeploymentId)}
        onClose={() => {
          setArtifactDownloadError(null);
          downloadArtifactMutation.reset();
          setDetailDeploymentId(null);
        }}
        title="Deployment Snapshot"
        description="Immutable source and configuration snapshot recorded at queue time."
      >
        {detailQuery.isLoading ? (
          <div className="space-y-3">
            <div className="h-16 animate-pulse rounded-md bg-surface-elevated" />
            <div className="h-28 animate-pulse rounded-md bg-surface-elevated" />
          </div>
        ) : detailQuery.isError || !detailQuery.data ? (
          <div className="flex items-start justify-between gap-3 rounded-md border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
            <span>
              {detailQuery.error instanceof ApiClientError
                ? detailQuery.error.message
                : 'Failed to load deployment snapshot.'}
            </span>
            <Button variant="secondary" size="sm" onClick={() => void detailQuery.refetch()}>
              Retry
            </Button>
          </div>
        ) : (
          <DeploymentDetailSnapshotView
            deployment={detailQuery.data}
            events={eventsQuery.data?.items ?? []}
            eventsLoading={eventsQuery.isLoading}
            eventsError={
              eventsQuery.isError
                ? eventsQuery.error instanceof ApiClientError
                  ? eventsQuery.error.message
                  : 'Unable to load execution event history.'
                : null
            }
            onDownloadArtifact={() => {
              if (!detailDeploymentId) return;
              setArtifactDownloadError(null);
              downloadArtifactMutation.mutate(detailDeploymentId, {
                onError: (err) => {
                  setArtifactDownloadError(
                    err instanceof ApiClientError
                      ? err.message
                      : 'Failed to download build artifact.',
                  );
                },
              });
            }}
            isDownloadingArtifact={downloadArtifactMutation.isPending}
            artifactDownloadError={artifactDownloadError}
          />
        )}
      </Modal>

      {/* Cancel Deployment Confirmation Modal */}
      <Modal
        open={Boolean(cancellingDeployment)}
        onClose={() => setCancellingDeployment(null)}
        title="Cancel Deployment"
        description={
          cancellingDeployment?.status === 'QUEUED'
            ? 'Cancels this queued deployment without deleting its immutable snapshot.'
            : 'Requests cooperative cancellation for this active deployment and records the stop once acknowledged.'
        }
      >
        <div className="space-y-4">
          <p className="text-xs text-zinc-300">
            Cancel deployment for{' '}
            <span className="font-semibold text-zinc-100">
              {cancellingDeployment?.environmentName}
            </span>{' '}
            on{' '}
            <span className="font-mono text-zinc-200">{cancellingDeployment?.gitRef}</span> (
            <span className="font-mono text-zinc-200">
              {cancellingDeployment ? formatShortSha(cancellingDeployment.commitSha) : ''}
            </span>
            )?
          </p>

          <Input
            id="cancel-deployment-reason"
            label="Cancellation Reason (optional)"
            value={cancelReason}
            placeholder="e.g. Superseded by newer commit"
            onChange={(e) => setCancelReason(e.target.value)}
          />

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setCancellingDeployment(null)}
              disabled={cancelMutation.isPending}
            >
              Keep Queued
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              isLoading={cancelMutation.isPending}
              onClick={handleConfirmCancel}
            >
              Confirm Cancel
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}

interface DeploymentsCardViewProps {
  canManage: boolean;
  canQueueDeployment: boolean;
  hasEnvironments: boolean;
  selectedRepositoryStatus: string | null;
  environments: ProjectEnvironmentDTO[];
  deployments: DeploymentDTO[];
  pagination: PaginationMeta | null;
  isLoading: boolean;
  isError: boolean;
  errorMessage: string;
  onRetry: () => void;
  environmentFilter: string;
  statusFilter: DeploymentStatus | '';
  onEnvironmentFilterChange: (environmentId: string) => void;
  onStatusFilterChange: (status: DeploymentStatus | '') => void;
  onPageChange: (page: number) => void;
  feedback: { kind: 'success' | 'error'; message: string } | null;
  onOpenCreate: () => void;
  onOpenDetail: (deployment: DeploymentDTO) => void;
  onOpenCancel: (deployment: DeploymentDTO) => void;
}

export function DeploymentsCardView({
  canManage,
  canQueueDeployment,
  hasEnvironments,
  selectedRepositoryStatus,
  environments,
  deployments,
  pagination,
  isLoading,
  isError,
  errorMessage,
  onRetry,
  environmentFilter,
  statusFilter,
  onEnvironmentFilterChange,
  onStatusFilterChange,
  onPageChange,
  feedback,
  onOpenCreate,
  onOpenDetail,
  onOpenCancel,
}: DeploymentsCardViewProps) {
  return (
    <Card>
      <CardHeader
        title="Deployments"
        description="Immutable source and configuration deployment snapshots across project environments."
        action={
          canManage ? (
            <Button size="sm" disabled={!canQueueDeployment} onClick={onOpenCreate}>
              <Rocket className="h-3.5 w-3.5" />
              Queue Deployment
            </Button>
          ) : null
        }
      />

      {/* Explicit scope banner: no fake workers or execution claims */}
      <div className="mb-4 flex items-start gap-2 rounded-md border border-sky-500/25 bg-sky-500/10 px-3.5 py-2.5 text-xs text-sky-200">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
        <span>
          Deployments capture an immutable GitHub commit, configuration, and encrypted environment
          snapshot backed by durable PostgreSQL worker orchestration. Isolated build sandboxes are
          not enabled in production yet.
        </span>
      </div>

      {!canManage ? (
        <div className="mb-4 flex items-center gap-2 rounded-md border border-border-default bg-surface-elevated/70 px-3 py-2 text-xs text-zinc-400">
          <Lock className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
          <span>Only project Owners and Admins can queue or cancel deployments.</span>
        </div>
      ) : !canQueueDeployment ? (
        <div className="mb-4 flex items-center gap-2 rounded-md border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span>
            {!hasEnvironments
              ? 'Create or initialize at least one project environment before queueing a deployment.'
              : selectedRepositoryStatus !== 'ACTIVE'
                ? 'Select an active GitHub repository for this project before queueing a deployment.'
                : 'Deployment prerequisites are not met.'}
          </span>
        </div>
      ) : null}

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

      {/* Filters */}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2">
          <label htmlFor="deployments-env-filter" className="text-xs text-zinc-400">
            Environment
          </label>
          <select
            id="deployments-env-filter"
            value={environmentFilter}
            onChange={(e) => onEnvironmentFilterChange(e.target.value)}
            className={SELECT_CLASSNAME}
          >
            <option value="">All environments</option>
            {environments.map((env) => (
              <option key={env.id} value={env.id}>
                {env.name} ({env.type})
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2">
          <label htmlFor="deployments-status-filter" className="text-xs text-zinc-400">
            Status
          </label>
          <select
            id="deployments-status-filter"
            value={statusFilter}
            onChange={(e) => onStatusFilterChange(e.target.value as DeploymentStatus | '')}
            className={SELECT_CLASSNAME}
          >
            <option value="">All statuses</option>
            {DEPLOYMENT_STATUSES.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </div>
      </div>

      {isLoading ? (
        <div className="space-y-3">
          <div className="h-12 animate-pulse rounded-md bg-surface-elevated" />
          <div className="h-24 animate-pulse rounded-md bg-surface-elevated" />
        </div>
      ) : isError ? (
        <div className="flex items-start justify-between gap-3 rounded-md border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
          <div className="flex items-start gap-2">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>{errorMessage}</span>
          </div>
          <Button variant="secondary" size="sm" onClick={onRetry}>
            Retry
          </Button>
        </div>
      ) : deployments.length === 0 ? (
        <div className="rounded-md border border-dashed border-border-default bg-canvas/50 px-5 py-8 text-center">
          <Rocket className="mx-auto mb-2 h-6 w-6 text-zinc-500" />
          <p className="text-sm font-medium text-zinc-200">No deployments recorded</p>
          <p className="mt-1 text-xs text-zinc-400">
            {environmentFilter || statusFilter
              ? 'No deployments match the current filters.'
              : 'Queue a deployment to lock in a GitHub commit and configuration snapshot.'}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="overflow-x-auto rounded-md border border-border-default">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="border-b border-border-default bg-surface-elevated/80 text-[11px] uppercase tracking-wider text-zinc-400">
                <tr>
                  <th className="px-3.5 py-2 font-medium">Environment</th>
                  <th className="px-3.5 py-2 font-medium">Status</th>
                  <th className="px-3.5 py-2 font-medium">Source & Commit</th>
                  <th className="px-3.5 py-2 font-medium">Initiated By</th>
                  <th className="px-3.5 py-2 font-medium">Queued At</th>
                  <th className="px-3.5 py-2 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle bg-canvas/50">
                {deployments.map((deployment) => {
                  const statusBadge = getDeploymentStatusBadge(deployment.status);
                  return (
                    <tr key={deployment.id} className="hover:bg-surface-elevated/40">
                      <td className="px-3.5 py-2.5">
                        <div className="font-medium text-zinc-100">{deployment.environmentName}</div>
                        <div className="font-mono text-[11px] text-zinc-500">
                          {deployment.environmentType}
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
                          {deployment.artifact?.state === 'AVAILABLE' ? (
                            <Badge tone="success">Artifact</Badge>
                          ) : null}
                        </div>
                        {deployment.attemptCount > 0 ? (
                          <div className="mt-1 font-mono text-[10px] text-zinc-500">
                            Attempt {deployment.attemptCount}/{deployment.maxAttempts}
                          </div>
                        ) : null}
                      </td>
                      <td className="px-3.5 py-2.5">
                        <div className="flex items-center gap-1.5 font-mono text-zinc-200">
                          <GitBranch className="h-3.5 w-3.5 text-sky-400" />
                          <span>{deployment.gitRef}</span>
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-zinc-400">
                          <GitCommit className="h-3 w-3 text-zinc-500" />
                          <span>{formatShortSha(deployment.commitSha)}</span>
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5 text-zinc-300">
                        <div className="flex items-center gap-1.5">
                          <User className="h-3.5 w-3.5 text-zinc-500" />
                          <span>{deployment.createdByUser.name}</span>
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5 text-zinc-400">
                        <div className="flex items-center gap-1.5">
                          <Clock className="h-3.5 w-3.5 text-zinc-500" />
                          <span>{new Date(deployment.queuedAt).toLocaleString()}</span>
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => onOpenDetail(deployment)}
                          >
                            Details
                          </Button>
                          {canManage && isCancellableStatus(deployment.status) ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-rose-400 hover:bg-rose-500/10 hover:text-rose-300"
                              onClick={() => onOpenCancel(deployment)}
                            >
                              Cancel
                            </Button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {pagination && pagination.totalPages > 1 ? (
            <div className="flex items-center justify-between border-t border-border-subtle pt-3 text-xs text-zinc-400">
              <span>
                Page {pagination.page} of {pagination.totalPages} ({pagination.total} total)
              </span>
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!pagination.hasPreviousPage}
                  onClick={() => onPageChange(pagination.page - 1)}
                >
                  Previous
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!pagination.hasNextPage}
                  onClick={() => onPageChange(pagination.page + 1)}
                >
                  Next
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </Card>
  );
}

interface CreateDeploymentModalProps {
  open: boolean;
  environments: ProjectEnvironmentDTO[];
  defaultBranch: string;
  isSubmitting: boolean;
  error: unknown;
  onClose: () => void;
  onCreate: (input: CreateProjectDeploymentInput) => void;
}

function CreateDeploymentModal({
  open,
  environments,
  defaultBranch,
  isSubmitting,
  error,
  onClose,
  onCreate,
}: CreateDeploymentModalProps) {
  const [environmentId, setEnvironmentId] = useState('');
  const [ref, setRef] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!open) return;
    const preferred = environments.find((e) => e.isDefault) ?? environments[0];
    setEnvironmentId(preferred?.id ?? '');
    setRef('');
    setFieldErrors({});
  }, [open, environments]);

  const selectedEnv = environments.find((e) => e.id === environmentId) ?? null;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});

    const idempotencyKey =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `ui-${crypto.randomUUID()}`
        : undefined;

    const candidate = {
      environmentId,
      ref: ref.trim() === '' ? undefined : ref.trim(),
      idempotencyKey,
    };

    const parsed = createProjectDeploymentSchema.safeParse(candidate);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? 'form');
        if (!next[key]) next[key] = issue.message;
      }
      setFieldErrors(next);
      return;
    }

    onCreate(parsed.data);
  }

  const serverError =
    error instanceof ApiClientError
      ? error.message
      : error
        ? 'Failed to create deployment.'
        : null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Queue Deployment"
      description="Resolves the branch or commit on GitHub and snapshots your project configuration without running builds."
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {serverError || fieldErrors.form ? (
          <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {fieldErrors.form ?? serverError}
          </div>
        ) : null}

        <div className="space-y-1.5">
          <label htmlFor="deploy-create-env" className="block text-xs font-medium text-zinc-300">
            Target Environment
          </label>
          <select
            id="deploy-create-env"
            value={environmentId}
            onChange={(e) => setEnvironmentId(e.target.value)}
            className={`w-full ${SELECT_CLASSNAME}`}
            required
          >
            {environments.map((env) => (
              <option key={env.id} value={env.id}>
                {env.name} ({env.type}){env.branch ? ` · ${env.branch}` : ''}
              </option>
            ))}
          </select>
          {fieldErrors.environmentId ? (
            <p className="text-xs text-rose-400">{fieldErrors.environmentId}</p>
          ) : null}
        </div>

        <Input
          id="deploy-create-ref"
          label="Git Branch or Reference (optional)"
          value={ref}
          placeholder={`Default: ${selectedEnv?.branch ?? defaultBranch}`}
          hint="Leave blank to deploy from the environment branch or repository default branch."
          error={fieldErrors.ref}
          className="font-mono text-xs"
          onChange={(e) => setRef(e.target.value)}
        />

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={isSubmitting}>
            Cancel
          </Button>
          <Button type="submit" size="sm" isLoading={isSubmitting}>
            <Rocket className="h-3.5 w-3.5" />
            Queue Deployment
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export interface DeploymentDetailSnapshotViewProps {
  deployment: DeploymentDTO;
  events?: DeploymentEventDTO[];
  eventsLoading?: boolean;
  eventsError?: string | null;
  onDownloadArtifact?: () => void;
  isDownloadingArtifact?: boolean;
  artifactDownloadError?: string | null;
}

export function DeploymentDetailSnapshotView({
  deployment,
  events = [],
  eventsLoading = false,
  eventsError = null,
  onDownloadArtifact,
  isDownloadingArtifact = false,
  artifactDownloadError = null,
}: DeploymentDetailSnapshotViewProps) {
  const statusBadge = getDeploymentStatusBadge(deployment.status);
  const overrideEntries = Object.entries(deployment.environmentConfigOverrides);
  const metadataEntries = Object.entries(deployment.buildMetadata);

  return (
    <div className="space-y-4 text-xs">
      {/* Status & Lifecycle */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border-default bg-canvas/60 px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
          <span className="font-semibold text-zinc-100">{deployment.environmentName}</span>
          <Badge tone="neutral">{deployment.environmentType}</Badge>
          <span className="font-mono text-[11px] text-zinc-400">
            Attempt {deployment.attemptCount}/{deployment.maxAttempts}
          </span>
        </div>
        <span className="font-mono text-[11px] text-zinc-400">{deployment.id}</span>
      </div>

      {deployment.status === 'QUEUED' ? (
        <div className="rounded-md border border-sky-500/25 bg-sky-500/10 px-3 py-2 text-sky-200">
          Queued — waiting for an available worker claim; immutable snapshots are locked.
        </div>
      ) : deployment.status === 'CLAIMED' || deployment.status === 'RUNNING' ? (
        <div className="rounded-md border border-sky-500/25 bg-sky-500/10 px-3 py-2 text-sky-200">
          {deployment.status === 'CLAIMED' ? 'Claimed' : 'Running'} on worker{' '}
          <span className="font-mono font-semibold">{deployment.workerId ?? 'worker'}</span> (attempt{' '}
          {deployment.attemptCount}/{deployment.maxAttempts}).
        </div>
      ) : deployment.status === 'CANCELLING' ? (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-200">
          Cancellation requested — awaiting cooperative stop confirmation from active worker{' '}
          <span className="font-mono">{deployment.workerId ?? ''}</span>.
        </div>
      ) : deployment.status === 'SUCCEEDED' ? (
        <div className="flex items-start gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-emerald-200">
          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
          <span>
            Finished cleanly at{' '}
            {deployment.finishedAt ? new Date(deployment.finishedAt).toLocaleString() : 'N/A'}.
          </span>
        </div>
      ) : deployment.status === 'FAILED' ? (
        <div className="flex items-start gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-rose-200">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
          <div>
            <div className="font-mono font-semibold">
              {deployment.failureCode ?? 'DEPLOYMENT_FAILED'}
            </div>
            <div className="mt-0.5 text-rose-200/90">
              {deployment.failureMessage ?? 'Deployment failed.'}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-2 rounded-md border border-border-default bg-surface-elevated/70 px-3 py-2 text-zinc-300">
          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-400" />
          <div>
            <div>
              Cancelled at{' '}
              {deployment.cancelledAt ? new Date(deployment.cancelledAt).toLocaleString() : 'N/A'}
              {deployment.cancelledByUser ? ` by ${deployment.cancelledByUser.name}` : ''}
            </div>
            {deployment.statusReason ? (
              <div className="mt-0.5 text-zinc-400">Reason: {deployment.statusReason}</div>
            ) : null}
          </div>
        </div>
      )}

      {/* Immutable Source Snapshot */}
      <div className="space-y-2">
        <h4 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          Source Snapshot
        </h4>
        <dl className="grid grid-cols-1 gap-2 rounded-md border border-border-default bg-canvas/50 p-3 font-mono sm:grid-cols-2">
          <div>
            <dt className="text-[11px] text-zinc-500">Repository</dt>
            <dd className="mt-0.5 flex items-center gap-1.5 text-zinc-100">
              <span>{deployment.repositoryFullName}</span>
              <a
                href={deployment.repositoryHtmlUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-sky-400 hover:text-sky-300"
                aria-label="Open repository on GitHub"
              >
                <ExternalLink className="h-3 w-3" />
              </a>
            </dd>
          </div>
          <div>
            <dt className="text-[11px] text-zinc-500">Requested Reference</dt>
            <dd className="mt-0.5 text-zinc-100">{deployment.gitRef}</dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="text-[11px] text-zinc-500">Resolved Commit SHA</dt>
            <dd className="mt-0.5 break-all text-zinc-100">{deployment.commitSha}</dd>
          </div>
          {deployment.commitMessage ? (
            <div className="sm:col-span-2">
              <dt className="text-[11px] text-zinc-500">Commit Summary</dt>
              <dd className="mt-0.5 font-sans text-zinc-300">{deployment.commitMessage}</dd>
            </div>
          ) : null}
          <div>
            <dt className="text-[11px] text-zinc-500">GitHub Repo ID</dt>
            <dd className="mt-0.5 text-zinc-300">{deployment.githubRepositoryId}</dd>
          </div>
          <div>
            <dt className="text-[11px] text-zinc-500">Initiated By</dt>
            <dd className="mt-0.5 font-sans text-zinc-300">
              {deployment.createdByUser.name} ({deployment.createdByUser.email})
            </dd>
          </div>
        </dl>
      </div>

      {/* Immutable Configuration Snapshot */}
      <div className="space-y-2">
        <h4 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          Configuration Snapshot
        </h4>
        <dl className="grid grid-cols-1 gap-2 rounded-md border border-border-default bg-canvas/50 p-3 font-mono sm:grid-cols-2">
          <div>
            <dt className="text-[11px] text-zinc-500">Framework / Runtime</dt>
            <dd className="mt-0.5 text-zinc-100">
              {deployment.framework} · {deployment.runtime}
              {deployment.runtimeVersion ? ` (${deployment.runtimeVersion})` : ''}
            </dd>
          </div>
          <div>
            <dt className="text-[11px] text-zinc-500">Package Manager</dt>
            <dd className="mt-0.5 text-zinc-100">{deployment.packageManager ?? 'None'}</dd>
          </div>
          <div>
            <dt className="text-[11px] text-zinc-500">Root Directory</dt>
            <dd className="mt-0.5 text-zinc-200">{deployment.rootDirectory}</dd>
          </div>
          <div>
            <dt className="text-[11px] text-zinc-500">Output Directory</dt>
            <dd className="mt-0.5 text-zinc-200">{deployment.outputDirectory ?? 'Default'}</dd>
          </div>
          <div>
            <dt className="text-[11px] text-zinc-500">Install Command</dt>
            <dd className="mt-0.5 text-zinc-200">{deployment.installCommand ?? 'None'}</dd>
          </div>
          <div>
            <dt className="text-[11px] text-zinc-500">Build Command</dt>
            <dd className="mt-0.5 text-zinc-200">{deployment.buildCommand ?? 'None'}</dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="text-[11px] text-zinc-500">Start Command</dt>
            <dd className="mt-0.5 text-zinc-200">{deployment.startCommand ?? 'None'}</dd>
          </div>
          {overrideEntries.length > 0 ? (
            <div className="sm:col-span-2">
              <dt className="text-[11px] text-zinc-500">Environment Overrides</dt>
              <dd className="mt-0.5 text-zinc-300">
                {overrideEntries.map(([k, v]) => `${k}=${String(v)}`).join(' · ')}
              </dd>
            </div>
          ) : null}
          {metadataEntries.length > 0 ? (
            <div className="sm:col-span-2">
              <dt className="text-[11px] text-zinc-500">Build Metadata</dt>
              <dd className="mt-0.5 text-zinc-300">
                {metadataEntries.map(([k, v]) => `${k}=${String(v)}`).join(' · ')}
              </dd>
            </div>
          ) : null}
        </dl>
      </div>

      {/* Execution Output Summary, Build Artifact & Redacted Logs */}
      {deployment.artifact ||
      deployment.outputSummary ||
      deployment.buildLogs !== null ||
      deployment.buildDurationMs !== null ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h4 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Sandbox Build Output
            </h4>
            {deployment.buildDurationMs !== null ? (
              <span className="font-mono text-[11px] text-zinc-400">
                Duration: {deployment.buildDurationMs}ms
              </span>
            ) : null}
          </div>

          {deployment.artifact ? (
            <div className="space-y-2 rounded-md border border-border-default bg-canvas/60 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Package className="h-3.5 w-3.5 text-sky-400" />
                  <span className="font-semibold text-zinc-100">Build Artifact</span>
                  <Badge tone={getArtifactStateBadge(deployment.artifact.state).tone}>
                    {getArtifactStateBadge(deployment.artifact.state).label}
                  </Badge>
                </div>
                {deployment.artifact.state === 'AVAILABLE' && onDownloadArtifact ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    isLoading={isDownloadingArtifact}
                    onClick={onDownloadArtifact}
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download Artifact
                  </Button>
                ) : null}
              </div>

              {artifactDownloadError ? (
                <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-rose-200">
                  {artifactDownloadError}
                </div>
              ) : null}

              {deployment.artifact.state === 'FAILED' ? (
                <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-rose-200">
                  <span className="font-mono font-semibold">
                    {deployment.artifact.failureCode ?? 'ARTIFACT_FAILED'}
                  </span>
                  {deployment.artifact.failureMessage ? ` — ${deployment.artifact.failureMessage}` : ''}
                </div>
              ) : deployment.artifact.state === 'EXPIRED' ? (
                <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-200">
                  Artifact retention period expired; download is no longer available.
                </div>
              ) : deployment.artifact.state === 'DELETED' ? (
                <div className="rounded-md border border-border-default bg-surface-elevated/60 px-3 py-2 text-zinc-300">
                  Artifact object has been deleted from private storage.
                </div>
              ) : deployment.artifact.state === 'UPLOADING' ? (
                <div className="rounded-md border border-sky-500/25 bg-sky-500/10 px-3 py-2 text-sky-200">
                  Artifact upload is in progress and has not been verified yet.
                </div>
              ) : null}

              <dl className="grid grid-cols-1 gap-2 font-mono sm:grid-cols-2">
                <div>
                  <dt className="text-[11px] text-zinc-500">Output Directory</dt>
                  <dd className="mt-0.5 text-zinc-100">{deployment.artifact.outputDirectory}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Files / Archive Size</dt>
                  <dd className="mt-0.5 text-zinc-100">
                    {deployment.artifact.fileCount} files ·{' '}
                    {formatByteSize(deployment.artifact.totalBytes)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Artifact SHA-256</dt>
                  <dd
                    className="mt-0.5 truncate text-zinc-300"
                    title={deployment.artifact.sha256Digest}
                  >
                    {deployment.artifact.sha256Digest.slice(0, 16)}…
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Storage / Retention</dt>
                  <dd className="mt-0.5 text-zinc-300">
                    {deployment.artifact.storageProvider}
                    {deployment.artifact.expiresAt
                      ? ` · Expires ${new Date(deployment.artifact.expiresAt).toLocaleDateString()}`
                      : ''}
                  </dd>
                </div>
              </dl>
            </div>
          ) : deployment.outputSummary ? (
            <div className="space-y-1.5">
              <dl className="grid grid-cols-1 gap-2 rounded-md border border-emerald-500/25 bg-emerald-500/5 p-3 font-mono sm:grid-cols-3">
                <div>
                  <dt className="text-[11px] text-zinc-500">Output Directory</dt>
                  <dd className="mt-0.5 text-zinc-100">{deployment.outputSummary.directory}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Validated Files / Size</dt>
                  <dd className="mt-0.5 text-zinc-100">
                    {deployment.outputSummary.fileCount} files · {deployment.outputSummary.totalBytes} B
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Manifest SHA-256</dt>
                  <dd className="mt-0.5 truncate text-zinc-300" title={deployment.outputSummary.digestSha256}>
                    {deployment.outputSummary.digestSha256.slice(0, 16)}…
                  </dd>
                </div>
              </dl>
              <p className="text-[11px] text-zinc-400">
                Build output metadata summary only — artifact storage is disabled on this environment.
              </p>
            </div>
          ) : null}

          {deployment.buildLogs !== null ? (
            <div className="rounded-md border border-border-default bg-canvas/70 p-3">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="font-mono text-[11px] text-zinc-400">Build Logs (Redacted)</span>
                {deployment.buildLogsTruncated ? (
                  <Badge tone="warning">Truncated</Badge>
                ) : null}
              </div>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-zinc-200">
                {deployment.buildLogs || '(no output)'}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Execution Event History */}
      <div className="space-y-2">
        <h4 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          Execution Event Timeline
        </h4>
        {eventsLoading ? (
          <div className="h-16 animate-pulse rounded-md bg-surface-elevated" />
        ) : eventsError ? (
          <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-rose-200">
            {eventsError}
          </div>
        ) : events.length === 0 ? (
          <div className="rounded-md border border-border-default bg-canvas/40 px-3 py-3 text-zinc-400">
            No lifecycle events recorded yet.
          </div>
        ) : (
          <ol className="space-y-1.5 rounded-md border border-border-default bg-canvas/50 p-3">
            {events.map((event) => (
              <li
                key={event.id}
                className="flex flex-col justify-between gap-1 border-b border-border-subtle pb-1.5 last:border-b-0 last:pb-0 sm:flex-row sm:items-center"
              >
                <div className="flex items-start gap-2">
                  <span className="font-mono text-[11px] text-zinc-500">#{event.sequence}</span>
                  <div>
                    <div className="font-mono text-[11px] text-zinc-200">
                      {event.type}
                      {event.workerId ? ` · ${event.workerId}` : ''}
                    </div>
                    <div className="text-zinc-400">{event.message}</div>
                  </div>
                </div>
                <span className="shrink-0 font-mono text-[11px] text-zinc-500">
                  {new Date(event.createdAt).toLocaleString()}
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}

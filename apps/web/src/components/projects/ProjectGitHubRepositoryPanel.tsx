import type {
  ProjectDetailDTO,
  ProjectGitHubRepositorySyncState,
  ProjectGitHubRepositorySyncStatus,
} from '@shipit/shared';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  ExternalLink,
  GitBranch,
  Lock,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  useProjectGitHubConnection,
  useProjectGitHubRepository,
  useSyncProjectGitHubRepository,
} from '../../hooks/useProjects';
import { ApiClientError } from '../../lib/api';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, CardHeader } from '../ui/Card';

interface ProjectGitHubRepositoryPanelProps {
  project: ProjectDetailDTO;
}

type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

function getLifecycleTone(status: ProjectGitHubRepositorySyncStatus): BadgeTone {
  switch (status) {
    case 'ACTIVE':
      return 'success';
    case 'ARCHIVED':
      return 'warning';
    case 'DISABLED':
    case 'INACCESSIBLE':
    case 'DELETED':
    case 'INSTALLATION_INACTIVE':
      return 'danger';
  }
}

function getLifecycleLabel(status: ProjectGitHubRepositorySyncStatus): string {
  switch (status) {
    case 'ACTIVE':
      return 'Active';
    case 'ARCHIVED':
      return 'Archived';
    case 'DISABLED':
      return 'Disabled';
    case 'INACCESSIBLE':
      return 'Inaccessible';
    case 'DELETED':
      return 'Deleted';
    case 'INSTALLATION_INACTIVE':
      return 'Installation Inactive';
  }
}

function getSyncStateBadge(
  state: ProjectGitHubRepositorySyncState,
  isPendingMutation: boolean,
): { tone: BadgeTone; label: string } {
  if (isPendingMutation || state === 'IN_PROGRESS') {
    return { tone: 'info', label: 'Sync in progress' };
  }
  switch (state) {
    case 'NEVER_SYNCED':
      return { tone: 'neutral', label: 'Never synchronized' };
    case 'SUCCEEDED':
      return { tone: 'success', label: 'Last sync succeeded' };
    case 'FAILED':
      return { tone: 'danger', label: 'Last sync failed' };
  }
}

function formatTimestamp(value: string | null): string {
  if (!value) {
    return 'Never';
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? 'Never' : parsed.toLocaleString();
}

export function ProjectGitHubRepositoryPanel({ project }: ProjectGitHubRepositoryPanelProps) {
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  const connectionQuery = useProjectGitHubConnection(project.id);
  const repositoryQuery = useProjectGitHubRepository(project.id);
  const syncMutation = useSyncProjectGitHubRepository(project.id);

  const canManageGitHub =
    project.currentUserRole === 'OWNER' || project.currentUserRole === 'ADMIN';

  const repositoryConnection = repositoryQuery.data;
  const selectedRepo = repositoryConnection?.repository ?? null;
  const syncTelemetry = repositoryConnection?.sync ?? null;
  const isSyncRunning = syncMutation.isPending || syncTelemetry?.state === 'IN_PROGRESS';
  const canTriggerSync =
    canManageGitHub &&
    Boolean(selectedRepo) &&
    !isSyncRunning &&
    selectedRepo?.syncStatus !== 'DELETED' &&
    selectedRepo?.syncStatus !== 'INSTALLATION_INACTIVE';

  function handleSync() {
    setFeedback(null);
    syncMutation.mutate(undefined, {
      onSuccess: (result) => {
        setFeedback({
          kind: result.synced ? 'success' : 'error',
          message: result.message,
        });
      },
      onError: (err) => {
        setFeedback({
          kind: 'error',
          message:
            err instanceof ApiClientError
              ? err.message
              : 'Failed to synchronize repository metadata.',
        });
      },
    });
  }

  return (
    <Card>
      <CardHeader
        title="GitHub Repository Synchronization"
        description="Authoritative repository state, sync attempt telemetry, and manual recovery."
        action={
          selectedRepo && syncTelemetry ? (
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={getLifecycleTone(selectedRepo.syncStatus)}>
                Repo: {getLifecycleLabel(selectedRepo.syncStatus)}
              </Badge>
              <Badge tone={getSyncStateBadge(syncTelemetry.state, syncMutation.isPending).tone}>
                {getSyncStateBadge(syncTelemetry.state, syncMutation.isPending).label}
              </Badge>
            </div>
          ) : null
        }
      />

      {repositoryQuery.isLoading || connectionQuery.isLoading ? (
        <div className="space-y-3">
          <div className="h-12 animate-pulse rounded-md bg-surface-elevated" />
          <div className="h-20 animate-pulse rounded-md bg-surface-elevated" />
        </div>
      ) : repositoryQuery.isError ? (
        <div className="flex items-start justify-between gap-3 rounded-md border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
          <div className="flex items-start gap-2">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>
              {repositoryQuery.error instanceof ApiClientError
                ? repositoryQuery.error.message
                : 'Unable to load repository synchronization status.'}
            </span>
          </div>
          <Button variant="secondary" size="sm" onClick={() => void repositoryQuery.refetch()}>
            Retry
          </Button>
        </div>
      ) : !connectionQuery.data?.connected ? (
        <div className="flex flex-col items-start justify-between gap-3 text-xs text-zinc-400 sm:flex-row sm:items-center">
          <p>No GitHub App installation is currently linked to this project.</p>
          <Link to="/settings">
            <Button variant="secondary" size="sm">
              Manage GitHub App
            </Button>
          </Link>
        </div>
      ) : !repositoryConnection?.selected || !selectedRepo || !syncTelemetry ? (
        <div className="text-xs text-zinc-400">
          Linked to GitHub installation{' '}
          <span className="font-mono text-zinc-200">
            {connectionQuery.data.installation?.accountLogin ?? 'configured'}
          </span>
          . No repository has been selected for this project yet.
        </div>
      ) : (
        <div className="space-y-4">
          {feedback ? (
            <div
              className={`flex items-start justify-between gap-3 rounded-md border px-3.5 py-2.5 text-xs ${
                feedback.kind === 'success'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
              }`}
            >
              <div className="flex items-start gap-2">
                {feedback.kind === 'success' ? (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                )}
                <span>{feedback.message}</span>
              </div>
              <button
                type="button"
                onClick={() => setFeedback(null)}
                className="font-mono text-[11px] opacity-80 hover:underline"
              >
                Dismiss
              </button>
            </div>
          ) : null}

          {syncTelemetry.state === 'FAILED' && syncTelemetry.lastErrorCode ? (
            <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-100">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-medium">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                  <span>Last synchronization failure:</span>
                  <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[11px] text-amber-200">
                    {syncTelemetry.lastErrorCode}
                  </span>
                </div>
                <Badge tone={syncTelemetry.retryable ? 'info' : 'danger'}>
                  {syncTelemetry.retryable ? 'Retry available' : 'Action required'}
                </Badge>
              </div>
              {syncTelemetry.lastErrorMessage ? (
                <p className="mt-1.5 text-amber-200/85">{syncTelemetry.lastErrorMessage}</p>
              ) : null}
            </div>
          ) : null}

          <div className="flex flex-col justify-between gap-4 rounded-md border border-border-subtle bg-canvas p-3.5 sm:flex-row sm:items-center">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm font-medium text-zinc-100">
                  {selectedRepo.fullName}
                </span>
                <Badge tone="neutral">
                  {selectedRepo.isPrivate ? (
                    <>
                      <Lock className="h-3 w-3" />
                      Private
                    </>
                  ) : (
                    'Public'
                  )}
                </Badge>
                <Badge tone="neutral">
                  <GitBranch className="h-3 w-3 text-sky-400" />
                  {selectedRepo.defaultBranch}
                </Badge>
              </div>
              {selectedRepo.description ? (
                <p className="text-xs text-zinc-400">{selectedRepo.description}</p>
              ) : null}
            </div>

            <div className="flex items-center gap-2">
              <a
                href={selectedRepo.htmlUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1.5 font-mono text-xs text-zinc-300 transition-colors hover:bg-surface-elevated hover:text-zinc-100"
              >
                GitHub
                <ExternalLink className="h-3 w-3" />
              </a>

              {canManageGitHub ? (
                <Button
                  type="button"
                  variant={syncTelemetry.retryable ? 'primary' : 'secondary'}
                  size="sm"
                  isLoading={isSyncRunning}
                  disabled={!canTriggerSync}
                  onClick={handleSync}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {syncTelemetry.retryable ? 'Retry Sync' : 'Sync Now'}
                </Button>
              ) : null}
            </div>
          </div>

          <dl className="grid gap-3 font-mono text-xs sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-md border border-border-subtle bg-canvas p-3">
              <dt className="flex items-center gap-1.5 text-zinc-500">
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                Last Successful Sync
              </dt>
              <dd className="mt-1 text-zinc-200">
                {formatTimestamp(syncTelemetry.lastSuccessfulAt)}
              </dd>
            </div>

            <div className="rounded-md border border-border-subtle bg-canvas p-3">
              <dt className="flex items-center gap-1.5 text-zinc-500">
                <Clock className="h-3.5 w-3.5 text-sky-400" />
                Last Attempt
              </dt>
              <dd className="mt-1 text-zinc-200">{formatTimestamp(syncTelemetry.lastAttemptAt)}</dd>
            </div>

            <div className="rounded-md border border-border-subtle bg-canvas p-3">
              <dt className="flex items-center gap-1.5 text-zinc-500">
                <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
                Last Failure
              </dt>
              <dd className="mt-1 text-zinc-200">{formatTimestamp(syncTelemetry.lastFailedAt)}</dd>
            </div>

            <div className="rounded-md border border-border-subtle bg-canvas p-3">
              <dt className="text-zinc-500">Attempts / Retry</dt>
              <dd className="mt-1 text-zinc-200">
                {syncTelemetry.attemptCount} attempt{syncTelemetry.attemptCount === 1 ? '' : 's'}
                {syncTelemetry.state === 'FAILED'
                  ? syncTelemetry.retryable
                    ? ' (Retryable)'
                    : ' (Not retryable)'
                  : ''}
              </dd>
            </div>
          </dl>
        </div>
      )}
    </Card>
  );
}

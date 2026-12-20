import { ArrowLeft, GitBranch, Pencil, ShieldAlert, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArchiveProjectDialog } from '../components/projects/ArchiveProjectDialog';
import { EditProjectDialog } from '../components/projects/EditProjectDialog';
import { ProjectDeploymentConfigPanel } from '../components/projects/ProjectDeploymentConfigPanel';
import { ProjectDeploymentsPanel } from '../components/projects/ProjectDeploymentsPanel';
import { ProjectEnvironmentsPanel } from '../components/projects/ProjectEnvironmentsPanel';
import { ProjectGitHubRepositoryPanel } from '../components/projects/ProjectGitHubRepositoryPanel';
import { ProjectMembersPanel } from '../components/projects/ProjectMembersPanel';
import { RoleBadge } from '../components/projects/RoleBadge';
import { Button } from '../components/ui/Button';
import { Card, CardHeader } from '../components/ui/Card';
import { PageHeader } from '../components/ui/PageHeader';
import { useProjectDetail } from '../hooks/useProjects';
import { ApiClientError } from '../lib/api';

export function ProjectDetailsPage() {
  const { projectId = '' } = useParams<{ projectId: string }>();
  const navigate = useNavigate();

  const [editOpen, setEditOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);

  const { data: project, isLoading, isError, error, refetch } = useProjectDetail(projectId);

  if (isLoading) {
    return (
      <div className="space-y-6">
        <div className="h-10 w-64 animate-pulse rounded-md bg-surface-elevated" />
        <div className="h-44 animate-pulse rounded-lg border border-border-subtle bg-surface" />
        <div className="h-56 animate-pulse rounded-lg border border-border-subtle bg-surface" />
      </div>
    );
  }

  if (isError || !project) {
    const apiErr = error instanceof ApiClientError ? error : null;
    const isAccessDenied = apiErr?.status === 403;
    const isNotFound = apiErr?.status === 404 || apiErr?.status === 400;

    return (
      <div className="space-y-6">
        <Link
          to="/projects"
          className="inline-flex items-center gap-1.5 font-mono text-xs text-zinc-400 hover:text-zinc-200"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to Projects
        </Link>

        <Card className="border-rose-500/30 bg-rose-500/5">
          <div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
            <div className="flex items-start gap-3">
              <ShieldAlert className="mt-0.5 h-5 w-5 text-rose-400" />
              <div>
                <h1 className="text-sm font-semibold text-rose-200">
                  {isAccessDenied
                    ? 'Access Denied'
                    : isNotFound
                      ? 'Project Not Found'
                      : 'Unable to Load Project'}
                </h1>
                <p className="mt-1 text-xs text-rose-300/80">
                  {apiErr?.message ?? 'An error occurred while retrieving project details.'}
                </p>
              </div>
            </div>
            {!isAccessDenied && !isNotFound ? (
              <Button variant="secondary" size="sm" onClick={() => void refetch()}>
                Retry
              </Button>
            ) : null}
          </div>
        </Card>
      </div>
    );
  }

  const canEdit =
    project.currentUserRole === 'OWNER' || project.currentUserRole === 'ADMIN';
  const canArchive = project.currentUserRole === 'OWNER';

  return (
    <div className="space-y-6">
      <div>
        <Link
          to="/projects"
          className="inline-flex items-center gap-1.5 font-mono text-xs text-zinc-400 transition-colors hover:text-zinc-200"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Projects
        </Link>
      </div>

      <PageHeader
        title={project.name}
        description={project.description ?? 'No project description configured.'}
        badge={<RoleBadge role={project.currentUserRole} />}
        actions={
          canEdit ? (
            <Button variant="secondary" size="sm" onClick={() => setEditOpen(true)}>
              <Pencil className="h-3.5 w-3.5" />
              Edit Project
            </Button>
          ) : null
        }
      />

      {/* Metadata Card */}
      <Card>
        <CardHeader
          title="Project Configuration"
          description="Core workspace metadata and branch settings."
        />
        <dl className="grid gap-4 font-mono text-xs sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-md border border-border-subtle bg-canvas p-3">
            <dt className="text-zinc-500">Slug</dt>
            <dd className="mt-1 truncate text-zinc-100">{project.slug}</dd>
          </div>
          <div className="rounded-md border border-border-subtle bg-canvas p-3">
            <dt className="text-zinc-500">Default Branch</dt>
            <dd className="mt-1 flex items-center gap-1.5 text-zinc-100">
              <GitBranch className="h-3.5 w-3.5 text-sky-400" />
              {project.defaultBranch}
            </dd>
          </div>
          <div className="rounded-md border border-border-subtle bg-canvas p-3">
            <dt className="text-zinc-500">Project ID</dt>
            <dd className="mt-1 truncate text-zinc-300" title={project.id}>
              {project.id}
            </dd>
          </div>
          <div className="rounded-md border border-border-subtle bg-canvas p-3">
            <dt className="text-zinc-500">Created</dt>
            <dd className="mt-1 text-zinc-300">
              {new Date(project.createdAt).toLocaleString()}
            </dd>
          </div>
        </dl>
      </Card>

      {/* GitHub Repository Synchronization & Telemetry */}
      <ProjectGitHubRepositoryPanel project={project} />

      {/* Deployment Configuration */}
      <ProjectDeploymentConfigPanel project={project} />

      {/* Environments & Encrypted Variables */}
      <ProjectEnvironmentsPanel project={project} />

      {/* Deployment Lifecycle & History */}
      <ProjectDeploymentsPanel project={project} />

      {/* Members & RBAC */}
      <ProjectMembersPanel project={project} />

      {/* Danger Zone (OWNER only) */}
      {canArchive ? (
        <Card className="border-rose-500/25">
          <CardHeader
            title="Danger Zone"
            description="Archive this project to remove it from active workspaces."
          />
          <div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
            <div className="text-xs text-zinc-400">
              Only project owners can archive projects. Archived projects become inaccessible to all
              members while preserving referential audit records.
            </div>
            <Button variant="danger" size="sm" onClick={() => setArchiveOpen(true)}>
              <Trash2 className="h-3.5 w-3.5" />
              Archive Project
            </Button>
          </div>
        </Card>
      ) : null}

      <EditProjectDialog open={editOpen} project={project} onClose={() => setEditOpen(false)} />

      <ArchiveProjectDialog
        open={archiveOpen}
        project={project}
        onClose={() => setArchiveOpen(false)}
        onArchived={() => {
          void navigate('/projects', { replace: true });
        }}
      />
    </div>
  );
}

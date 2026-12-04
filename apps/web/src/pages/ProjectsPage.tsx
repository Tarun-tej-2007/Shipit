import { ChevronLeft, ChevronRight, FolderGit2, GitBranch, Plus, Search, Users } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CreateProjectDialog } from '../components/projects/CreateProjectDialog';
import { RoleBadge } from '../components/projects/RoleBadge';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';
import { PageHeader } from '../components/ui/PageHeader';
import { useProjectsList } from '../hooks/useProjects';
import { ApiClientError } from '../lib/api';

const PAGE_SIZE = 6;

export function ProjectsPage() {
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 250);

    return () => {
      window.clearTimeout(timer);
    };
  }, [searchInput]);

  const { data, isLoading, isError, error, refetch, isFetching } = useProjectsList({
    page,
    limit: PAGE_SIZE,
    search: debouncedSearch || undefined,
  });

  const errorMessage =
    error instanceof ApiClientError
      ? error.message
      : 'Unable to load projects from the API.';

  return (
    <div className="space-y-6">
      <PageHeader
        title="Projects"
        description="Manage deployment projects, branch targets, and role-based workspace access."
        badge={
          data ? (
            <Badge tone="neutral">
              {data.pagination.total} {data.pagination.total === 1 ? 'project' : 'projects'}
            </Badge>
          ) : null
        }
        actions={
          <Button onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" />
            New Project
          </Button>
        }
      />

      {/* Search & Controls */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
          <input
            type="search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search projects by name..."
            aria-label="Search projects"
            className="h-9 w-full rounded-md border border-border bg-surface pl-9 pr-3 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500/60 focus:outline-none focus:ring-2 focus:ring-sky-500/30"
          />
        </div>

        {isFetching && !isLoading ? (
          <span className="font-mono text-xs text-zinc-500">Syncing...</span>
        ) : null}
      </div>

      {/* Loading State */}
      {isLoading ? (
        <div className="grid gap-4 md:grid-cols-2">
          {Array.from({ length: 4 }).map((_, index) => (
            <div
              key={index}
              className="h-36 animate-pulse rounded-lg border border-border-subtle bg-surface"
            />
          ))}
        </div>
      ) : isError ? (
        <Card className="border-rose-500/30 bg-rose-500/5">
          <div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
            <div>
              <h2 className="text-sm font-semibold text-rose-200">Failed to load projects</h2>
              <p className="mt-1 text-xs text-rose-300/80">{errorMessage}</p>
            </div>
            <Button variant="secondary" size="sm" onClick={() => void refetch()}>
              Retry
            </Button>
          </div>
        </Card>
      ) : data && data.items.length === 0 ? (
        <Card className="py-12 text-center">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-lg border border-border bg-surface-elevated text-zinc-400">
            <FolderGit2 className="h-5 w-5" />
          </div>
          <h2 className="mt-4 text-sm font-semibold text-zinc-100">
            {debouncedSearch ? 'No matching projects' : 'No projects yet'}
          </h2>
          <p className="mx-auto mt-1.5 max-w-md text-xs text-zinc-400">
            {debouncedSearch
              ? `No accessible projects matched "${debouncedSearch}". Try adjusting your search filter.`
              : 'Create your first ShipIt project to establish repository configuration and team permissions.'}
          </p>
          <div className="mt-5 flex justify-center gap-2">
            {debouncedSearch ? (
              <Button variant="secondary" size="sm" onClick={() => setSearchInput('')}>
                Clear Search
              </Button>
            ) : null}
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="h-3.5 w-3.5" />
              Create Project
            </Button>
          </div>
        </Card>
      ) : data ? (
        <>
          <div className="grid gap-4 md:grid-cols-2">
            {data.items.map((project) => (
              <Link
                key={project.id}
                to={`/projects/${project.id}`}
                className="group block rounded-lg border border-border-subtle bg-surface p-5 transition-colors hover:border-border-strong hover:bg-surface-elevated/60"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="truncate text-sm font-semibold text-zinc-100 group-hover:text-sky-300">
                      {project.name}
                    </h2>
                    <p className="mt-0.5 truncate font-mono text-xs text-zinc-500">
                      {project.slug}
                    </p>
                  </div>
                  <RoleBadge role={project.currentUserRole} />
                </div>

                <p className="mt-3 line-clamp-2 min-h-[2.5rem] text-xs leading-relaxed text-zinc-400">
                  {project.description ?? 'No project description provided.'}
                </p>

                <div className="mt-4 flex items-center justify-between border-t border-border-subtle pt-3 font-mono text-[11px] text-zinc-500">
                  <div className="flex items-center gap-3">
                    <span className="inline-flex items-center gap-1">
                      <GitBranch className="h-3 w-3" />
                      {project.defaultBranch}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Users className="h-3 w-3" />
                      {project.memberCount}
                    </span>
                  </div>
                  <span>Updated {new Date(project.updatedAt).toLocaleDateString()}</span>
                </div>
              </Link>
            ))}
          </div>

          {/* Pagination */}
          {data.pagination.totalPages > 1 ? (
            <div className="flex items-center justify-between border-t border-border-subtle pt-4">
              <p className="font-mono text-xs text-zinc-500">
                Page {data.pagination.page} of {data.pagination.totalPages} ({data.pagination.total}{' '}
                total)
              </p>
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!data.pagination.hasPreviousPage}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  Previous
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!data.pagination.hasNextPage}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      <CreateProjectDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(projectId) => {
          void navigate(`/projects/${projectId}`);
        }}
      />
    </div>
  );
}

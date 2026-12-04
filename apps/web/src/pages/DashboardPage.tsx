import { Link } from 'react-router-dom';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Card, CardHeader } from '../components/ui/Card';
import { PageHeader } from '../components/ui/PageHeader';
import { useHealth } from '../hooks/useHealth';

export function DashboardPage() {
  const { data: health, isLoading, isError, refetch, isFetching } = useHealth();

  return (
    <div className="space-y-6">
      <PageHeader
        title="Dashboard"
        description="Phase 1 foundation workspace. Deployment metrics and activity feeds will be introduced in later phases."
        badge={<Badge tone="info">Phase 1 Placeholder</Badge>}
        actions={
          <Button variant="secondary" size="sm" onClick={() => void refetch()} isLoading={isFetching}>
            Refresh Health
          </Button>
        }
      />

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader
            title="Backend Connectivity"
            description="Live status from GET /api/v1/health"
            action={
              <Badge tone={isError ? 'danger' : health?.status === 'ok' ? 'success' : 'neutral'}>
                {isLoading ? 'Checking' : isError ? 'Unreachable' : health?.status ?? 'Unknown'}
              </Badge>
            }
          />
          <dl className="space-y-2 font-mono text-xs">
            <div className="flex justify-between text-zinc-400">
              <dt>Service</dt>
              <dd className="text-zinc-200">{health?.service ?? '—'}</dd>
            </div>
            <div className="flex justify-between text-zinc-400">
              <dt>Environment</dt>
              <dd className="text-zinc-200">{health?.environment ?? '—'}</dd>
            </div>
            <div className="flex justify-between text-zinc-400">
              <dt>Database</dt>
              <dd className="text-zinc-200">{health?.checks.database ?? '—'}</dd>
            </div>
            <div className="flex justify-between text-zinc-400">
              <dt>Uptime</dt>
              <dd className="text-zinc-200">
                {typeof health?.uptimeSeconds === 'number' ? `${health.uptimeSeconds}s` : '—'}
              </dd>
            </div>
          </dl>
        </Card>

        <Card>
          <CardHeader
            title="Route Scaffolding"
            description="Placeholder routes established for upcoming product modules"
          />
          <div className="space-y-3 text-sm text-zinc-400">
            <p>
              Core routing, layout primitives, and API client plumbing are active. Proceed to{' '}
              <Link to="/projects" className="text-sky-400 hover:underline">
                Projects
              </Link>{' '}
              or{' '}
              <Link to="/settings" className="text-sky-400 hover:underline">
                Settings
              </Link>{' '}
              to inspect remaining placeholder views.
            </p>
            <div className="flex flex-wrap gap-2 pt-1">
              <Badge>/login</Badge>
              <Badge>/register</Badge>
              <Badge>/dashboard</Badge>
              <Badge>/projects</Badge>
              <Badge>/settings</Badge>
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
}

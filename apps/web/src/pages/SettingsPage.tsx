import type { GitHubInstallInitiationDTO, GitHubStatusDTO } from '@shipit/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, ExternalLink, GitBranch, ShieldAlert } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Card, CardHeader } from '../components/ui/Card';
import { PageHeader } from '../components/ui/PageHeader';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';

export function SettingsPage() {
  const { user, authedRequest } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const githubOutcome = searchParams.get('github');
  const installationId = searchParams.get('installation_id');
  const githubLogin = searchParams.get('github_login');
  const accountLogin = searchParams.get('account_login');
  const errorCode = searchParams.get('code');

  const statusQuery = useQuery({
    queryKey: ['github', 'status'],
    enabled: Boolean(user),
    queryFn: () => authedRequest<GitHubStatusDTO>('/github/status'),
    retry: false,
  });

  const initiateMutation = useMutation({
    mutationFn: () =>
      authedRequest<GitHubInstallInitiationDTO>('/github/install', {
        method: 'POST',
        body: {},
      }),
    onSuccess: (data) => {
      if (data.redirectUrl.startsWith('https://github.com/apps/')) {
        window.location.assign(data.redirectUrl);
      }
    },
  });

  function clearCallbackBanner() {
    const next = new URLSearchParams(searchParams);
    next.delete('github');
    next.delete('installation_id');
    next.delete('github_login');
    next.delete('account_login');
    next.delete('code');
    setSearchParams(next, { replace: true });
  }

  const initiateErrorMessage =
    initiateMutation.error instanceof ApiClientError
      ? initiateMutation.error.message
      : initiateMutation.error
        ? 'Failed to initiate GitHub App installation.'
        : null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        description="Account profile, active sessions, and platform integrations."
        badge={<Badge tone="neutral">Workspace</Badge>}
      />

      <Card>
        <CardHeader
          title="Workspace & Security Settings"
          description="Authentication session status and token controls."
        />
        <p className="text-sm text-zinc-400">
          Backend authentication endpoints (
          <span className="font-mono text-zinc-300">/api/v1/auth/*</span>) support access token
          verification, refresh token rotation, and session revocation.
        </p>
      </Card>

      <Card>
        <CardHeader
          title="GitHub App Integration"
          description="Verify GitHub identity and installation ownership via the GitHub App OAuth flow."
          action={
            user && statusQuery.data ? (
              <Badge tone={statusQuery.data.configured ? 'success' : 'neutral'}>
                {statusQuery.data.configured
                  ? `App: ${statusQuery.data.appName ?? 'configured'}`
                  : 'Not configured'}
              </Badge>
            ) : null
          }
        />

        {githubOutcome === 'connected' ? (
          <div className="mb-4 flex items-start justify-between gap-3 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-200">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
              <div>
                <p className="font-medium text-emerald-100">
                  GitHub App installation verified
                </p>
                <p className="mt-0.5 text-emerald-200/80">
                  Verified GitHub user{' '}
                  <span className="font-mono">{githubLogin ?? 'unknown'}</span> for installation{' '}
                  <span className="font-mono">#{installationId ?? '—'}</span>
                  {accountLogin ? (
                    <>
                      {' '}
                      on <span className="font-mono">{accountLogin}</span>
                    </>
                  ) : null}
                  . Persistent installation storage will be added in the next milestone.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={clearCallbackBanner}
              className="font-mono text-[11px] text-emerald-300 hover:underline"
            >
              Dismiss
            </button>
          </div>
        ) : null}

        {githubOutcome === 'error' ? (
          <div className="mb-4 flex items-start justify-between gap-3 rounded-md border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
            <div className="flex items-start gap-2.5">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <div>
                <p className="font-medium text-rose-100">GitHub authorization failed</p>
                <p className="mt-0.5 text-rose-200/80">
                  Verification did not complete (
                  <span className="font-mono">{errorCode ?? 'GITHUB_CALLBACK_FAILED'}</span>).
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={clearCallbackBanner}
              className="font-mono text-[11px] text-rose-300 hover:underline"
            >
              Dismiss
            </button>
          </div>
        ) : null}

        {!user ? (
          <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
            <p className="text-sm text-zinc-400">
              Sign in to connect and verify your GitHub App installation.
            </p>
            <Link to="/login">
              <Button variant="secondary" size="sm">
                Sign In
              </Button>
            </Link>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
              <div className="text-xs text-zinc-400">
                Initiates a CSRF-protected OAuth state redirect to GitHub and verifies installation
                ownership server-side.
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                isLoading={initiateMutation.isPending}
                disabled={statusQuery.data?.configured === false}
                onClick={() => initiateMutation.mutate()}
              >
                <GitBranch className="h-3.5 w-3.5" />
                Connect GitHub App
                <ExternalLink className="h-3 w-3" />
              </Button>
            </div>

            {initiateErrorMessage ? (
              <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {initiateErrorMessage}
              </div>
            ) : null}
          </div>
        )}
      </Card>
    </div>
  );
}

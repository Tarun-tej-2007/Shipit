import { Badge } from '../components/ui/Badge';
import { Card, CardHeader } from '../components/ui/Card';
import { PageHeader } from '../components/ui/PageHeader';

export function SettingsPage() {
  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        description="Account profile, active sessions, and platform preferences."
        badge={<Badge tone="neutral">Placeholder</Badge>}
      />

      <Card>
        <CardHeader
          title="Workspace & Security Settings"
          description="Session management and token revocation controls will live here."
        />
        <p className="text-sm text-zinc-400">
          Backend authentication endpoints (<span className="font-mono text-zinc-300">/api/v1/auth/*</span>)
          support access token verification, refresh token rotation, and session revocation.
        </p>
      </Card>
    </div>
  );
}

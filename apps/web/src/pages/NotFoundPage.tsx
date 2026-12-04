import { Link } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';

export function NotFoundPage() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-canvas px-4">
      <Card className="max-w-md text-center">
        <p className="font-mono text-xs uppercase tracking-widest text-zinc-500">404</p>
        <h1 className="mt-2 text-lg font-semibold text-zinc-100">Route not found</h1>
        <p className="mt-2 text-sm text-zinc-400">
          The requested console route does not exist in this workspace.
        </p>
        <div className="mt-6">
          <Link to="/dashboard">
            <Button variant="secondary">Return to Dashboard</Button>
          </Link>
        </div>
      </Card>
    </div>
  );
}

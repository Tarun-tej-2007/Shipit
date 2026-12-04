import { Rocket } from 'lucide-react';
import { Link, Outlet } from 'react-router-dom';

export function AuthLayout() {
  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center bg-canvas px-4 py-12">
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 bg-[radial-gradient(circle_at_top,_rgba(56,189,248,0.08),_transparent_45%)]"
      />

      <div className="relative z-10 w-full max-w-md space-y-6">
        <div className="flex flex-col items-center text-center">
          <Link
            to="/dashboard"
            className="inline-flex items-center gap-2.5 rounded-lg border border-border-subtle bg-surface px-3.5 py-2 transition-colors hover:border-border-strong"
          >
            <span className="flex h-6 w-6 items-center justify-center rounded bg-sky-500/15 text-sky-400">
              <Rocket className="h-3.5 w-3.5" />
            </span>
            <span className="font-mono text-sm font-semibold tracking-tight text-zinc-100">
              ShipIt
            </span>
          </Link>
          <p className="mt-3 text-xs font-mono uppercase tracking-widest text-zinc-500">
            Developer Deployment Platform
          </p>
        </div>

        <Outlet />

        <p className="text-center text-xs text-zinc-600">
          Phase 1 Foundation &middot; JWT + HttpOnly Refresh Token Auth
        </p>
      </div>
    </div>
  );
}

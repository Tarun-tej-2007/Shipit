import {
  FolderGit2,
  LayoutDashboard,
  LogIn,
  LogOut,
  Menu,
  Rocket,
  Settings,
  UserPlus,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { useHealth } from '../../hooks/useHealth';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { StatusIndicator } from '../ui/StatusIndicator';

const primaryNav = [
  { to: '/dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/projects', label: 'Projects', icon: FolderGit2 },
  { to: '/settings', label: 'Settings', icon: Settings },
] as const;

const authNav = [
  { to: '/login', label: 'Sign In', icon: LogIn },
  { to: '/register', label: 'Register', icon: UserPlus },
] as const;

export function AppLayout() {
  const [mobileOpen, setMobileOpen] = useState(false);
  const { data: health, isLoading, isError } = useHealth();
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  async function handleLogout() {
    await logout();
    void navigate('/login', { replace: true });
  }

  const statusState = isLoading
    ? 'checking'
    : isError || !health
      ? 'offline'
      : health.status === 'ok'
        ? 'online'
        : 'degraded';

  const statusLabel = isLoading
    ? 'API: checking'
    : isError || !health
      ? 'API: offline'
      : health.status === 'ok'
        ? 'API: operational'
        : 'API: degraded';

  return (
    <div className="flex min-h-screen bg-canvas text-zinc-100">
      {/* Desktop Sidebar */}
      <aside className="hidden w-64 shrink-0 flex-col border-r border-border-subtle bg-surface md:flex">
        <div className="flex h-14 items-center justify-between border-b border-border-subtle px-5">
          <Link to="/dashboard" className="flex items-center gap-2.5">
            <span className="flex h-7 w-7 items-center justify-center rounded-md border border-sky-500/30 bg-sky-500/15 text-sky-400">
              <Rocket className="h-4 w-4" />
            </span>
            <span className="font-mono text-sm font-semibold tracking-tight text-zinc-50">
              ShipIt
            </span>
          </Link>
          <Badge tone="info">v0.1</Badge>
        </div>

        <nav className="flex-1 space-y-6 p-4">
          <div className="space-y-1">
            <p className="px-2.5 pb-1 font-mono text-[10px] font-medium uppercase tracking-widest text-zinc-500">
              Workspace
            </p>
            {primaryNav.map(({ to, label, icon: Icon }) => (
              <NavLink
                key={to}
                to={to}
                className={({ isActive }) =>
                  `flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium transition-colors ${
                    isActive
                      ? 'bg-surface-elevated text-zinc-50 ring-1 ring-border'
                      : 'text-zinc-400 hover:bg-surface-elevated/60 hover:text-zinc-200'
                  }`
                }
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{label}</span>
              </NavLink>
            ))}
          </div>

          <div className="space-y-1">
            <p className="px-2.5 pb-1 font-mono text-[10px] font-medium uppercase tracking-widest text-zinc-500">
              {user ? 'Session' : 'Authentication'}
            </p>
            {user ? (
              <div className="space-y-2 px-1">
                <div className="rounded-md border border-border-subtle bg-canvas px-2.5 py-2">
                  <p className="truncate text-xs font-medium text-zinc-200">{user.name}</p>
                  <p className="truncate font-mono text-[11px] text-zinc-500">{user.email}</p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleLogout()}
                  className="w-full justify-start text-zinc-400 hover:text-zinc-100"
                >
                  <LogOut className="h-4 w-4" />
                  Sign Out
                </Button>
              </div>
            ) : (
              authNav.map(({ to, label, icon: Icon }) => (
                <NavLink
                  key={to}
                  to={to}
                  className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-zinc-400 transition-colors hover:bg-surface-elevated/60 hover:text-zinc-200"
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{label}</span>
                </NavLink>
              ))
            )}
          </div>
        </nav>

        <div className="border-t border-border-subtle p-4">
          <div className="rounded-md border border-border-subtle bg-canvas px-3 py-2.5">
            <p className="font-mono text-[11px] font-medium text-zinc-300">Phase 2.1 Active</p>
            <p className="mt-0.5 text-[11px] text-zinc-500">
              Project management &amp; RBAC
            </p>
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between border-b border-border-subtle bg-canvas/85 px-4 backdrop-blur-md sm:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileOpen((prev) => !prev)}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border-subtle bg-surface text-zinc-400 hover:text-zinc-100 md:hidden"
              aria-label="Toggle navigation"
            >
              {mobileOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </button>
            <span className="font-mono text-xs text-zinc-500">shipit / console</span>
          </div>

          <div className="flex items-center gap-3">
            <StatusIndicator state={statusState} label={statusLabel} />
          </div>
        </header>

        {/* Mobile Navigation */}
        {mobileOpen ? (
          <nav className="border-b border-border-subtle bg-surface p-3 md:hidden">
            <div className="space-y-1">
              {primaryNav.map(({ to, label, icon: Icon }) => (
                <NavLink
                  key={to}
                  to={to}
                  onClick={() => setMobileOpen(false)}
                  className={({ isActive }) =>
                    `flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium ${
                      isActive
                        ? 'bg-surface-elevated text-zinc-50'
                        : 'text-zinc-400 hover:bg-surface-elevated/60 hover:text-zinc-200'
                    }`
                  }
                >
                  <Icon className="h-4 w-4" />
                  <span>{label}</span>
                </NavLink>
              ))}
              {user ? (
                <button
                  type="button"
                  onClick={() => {
                    setMobileOpen(false);
                    void handleLogout();
                  }}
                  className="flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium text-zinc-400 hover:bg-surface-elevated/60 hover:text-zinc-200"
                >
                  <LogOut className="h-4 w-4" />
                  <span>Sign Out ({user.email})</span>
                </button>
              ) : (
                authNav.map(({ to, label, icon: Icon }) => (
                  <NavLink
                    key={to}
                    to={to}
                    onClick={() => setMobileOpen(false)}
                    className="flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium text-zinc-400 hover:bg-surface-elevated/60 hover:text-zinc-200"
                  >
                    <Icon className="h-4 w-4" />
                    <span>{label}</span>
                  </NavLink>
                ))
              )}
            </div>
          </nav>
        ) : null}

        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

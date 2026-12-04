import { type AuthResponse, type LoginInput, loginSchema } from '@shipit/shared';
import { useMutation } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { Card, CardHeader } from '../components/ui/Card';
import { Input } from '../components/ui/Input';
import { useAuth } from '../context/AuthContext';
import { ApiClientError, apiRequest } from '../lib/api';

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { setAuthSession } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<keyof LoginInput, string>>>({});

  const fromPath =
    (location.state as { from?: { pathname?: string } } | null)?.from?.pathname ?? '/projects';

  const loginMutation = useMutation({
    mutationFn: (payload: LoginInput) =>
      apiRequest<AuthResponse>('/auth/login', {
        method: 'POST',
        body: payload,
      }),
    onSuccess: (data) => {
      setAuthSession(data);
      void navigate(fromPath, { replace: true });
    },
  });

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});

    const parsed = loginSchema.safeParse({ email, password });
    if (!parsed.success) {
      const nextErrors: Partial<Record<keyof LoginInput, string>> = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0] as keyof LoginInput | undefined;
        if (key && !nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setFieldErrors(nextErrors);
      return;
    }

    loginMutation.mutate(parsed.data);
  }

  const errorMessage =
    loginMutation.error instanceof ApiClientError
      ? loginMutation.error.message
      : loginMutation.error
        ? 'Unable to reach authentication service'
        : null;

  return (
    <Card>
      <CardHeader
        title="Sign in to ShipIt"
        description="Authenticate with your developer account credentials."
      />

      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        <Input
          label="Email"
          type="email"
          autoComplete="email"
          placeholder="dev@shipit.local"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={fieldErrors.email}
        />

        <Input
          label="Password"
          type="password"
          autoComplete="current-password"
          placeholder="••••••••••••"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={fieldErrors.password}
        />

        {errorMessage ? (
          <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {errorMessage}
          </div>
        ) : null}

        {loginMutation.isSuccess ? (
          <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
            Signed in as <span className="font-mono">{loginMutation.data.user.email}</span>.{' '}
            <Link to="/dashboard" className="underline hover:text-emerald-200">
              Continue to dashboard
            </Link>
          </div>
        ) : null}

        <Button type="submit" className="w-full" isLoading={loginMutation.isPending}>
          Sign In
        </Button>
      </form>

      <div className="mt-5 border-t border-border-subtle pt-4 text-center text-xs text-zinc-400">
        Need an account?{' '}
        <Link to="/register" className="font-medium text-sky-400 hover:text-sky-300">
          Create one
        </Link>
      </div>
    </Card>
  );
}

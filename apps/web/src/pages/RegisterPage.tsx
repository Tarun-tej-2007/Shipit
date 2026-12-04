import { type AuthResponse, type RegisterInput, registerSchema } from '@shipit/shared';
import { useMutation } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { Card, CardHeader } from '../components/ui/Card';
import { Input } from '../components/ui/Input';
import { useAuth } from '../context/AuthContext';
import { ApiClientError, apiRequest } from '../lib/api';

export function RegisterPage() {
  const navigate = useNavigate();
  const { setAuthSession } = useAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<keyof RegisterInput, string>>>({});

  const registerMutation = useMutation({
    mutationFn: (payload: RegisterInput) =>
      apiRequest<AuthResponse>('/auth/register', {
        method: 'POST',
        body: payload,
      }),
    onSuccess: (data) => {
      setAuthSession(data);
      void navigate('/projects', { replace: true });
    },
  });

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});

    const parsed = registerSchema.safeParse({ name, email, password });
    if (!parsed.success) {
      const nextErrors: Partial<Record<keyof RegisterInput, string>> = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0] as keyof RegisterInput | undefined;
        if (key && !nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setFieldErrors(nextErrors);
      return;
    }

    registerMutation.mutate(parsed.data);
  }

  const errorMessage =
    registerMutation.error instanceof ApiClientError
      ? registerMutation.error.message
      : registerMutation.error
        ? 'Unable to reach authentication service'
        : null;

  return (
    <Card>
      <CardHeader
        title="Create a ShipIt account"
        description="Provision your developer workspace and API credentials."
      />

      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        <Input
          label="Name"
          type="text"
          autoComplete="name"
          placeholder="Ada Lovelace"
          value={name}
          onChange={(e) => setName(e.target.value)}
          error={fieldErrors.name}
        />

        <Input
          label="Email"
          type="email"
          autoComplete="email"
          placeholder="ada@shipit.local"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={fieldErrors.email}
        />

        <Input
          label="Password"
          type="password"
          autoComplete="new-password"
          placeholder="Min 8 chars, upper, lower, digit"
          hint="Minimum 8 characters with uppercase, lowercase, and a number."
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={fieldErrors.password}
        />

        {errorMessage ? (
          <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {errorMessage}
          </div>
        ) : null}

        {registerMutation.isSuccess ? (
          <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
            Account created for <span className="font-mono">{registerMutation.data.user.email}</span>
            .{' '}
            <Link to="/dashboard" className="underline hover:text-emerald-200">
              Continue to dashboard
            </Link>
          </div>
        ) : null}

        <Button type="submit" className="w-full" isLoading={registerMutation.isPending}>
          Create Account
        </Button>
      </form>

      <div className="mt-5 border-t border-border-subtle pt-4 text-center text-xs text-zinc-400">
        Already have an account?{' '}
        <Link to="/login" className="font-medium text-sky-400 hover:text-sky-300">
          Sign in
        </Link>
      </div>
    </Card>
  );
}

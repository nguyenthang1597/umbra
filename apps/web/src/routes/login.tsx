import { useMutation, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { TerminalSquare } from 'lucide-react';
import { useState } from 'react';

import { Button } from '#/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '#/components/ui/card';
import { Input } from '#/components/ui/input';
import { Label } from '#/components/ui/label';
import { authClient, unwrapAuthResult } from '#/lib/auth-client';

export const Route = createFileRoute('/login')({
  component: LoginPage,
});

function LoginPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const submitMutation = useMutation({
    mutationFn: async () => {
      if (mode === 'signin') {
        unwrapAuthResult(
          await authClient.signIn.email({
            email: email.trim(),
            password,
          }),
        );
        return 'signin';
      }
      unwrapAuthResult(
        await authClient.signUp.email({
          email: email.trim(),
          name: name.trim(),
          password,
        }),
      );
      return 'signup';
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : 'Authentication failed');
    },
    onSuccess: async (kind) => {
      setError(null);
      await queryClient.invalidateQueries();
      if (kind === 'signup') {
        setNotice(
          'Account created. Check your verification email if required, then sign in.',
        );
      }
      const { data: session } = await authClient.getSession();
      if (session) {
        await navigate({ to: '/' });
      }
    },
  });

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <Card className="w-full max-w-md">
        <CardHeader className="space-y-1">
          <div className="mb-2 flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <TerminalSquare className="h-4 w-4" />
            </div>
            <span className="text-base font-semibold">Umbra CI</span>
          </div>
          <CardTitle className="text-xl">
            {mode === 'signin' ? 'Sign in to Umbra' : 'Create your account'}
          </CardTitle>
          <CardDescription>
            Multi-tenant distributed CI with DinD job isolation.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="mb-4 grid grid-cols-2 rounded-md bg-muted p-1 text-xs font-medium">
            <button
              type="button"
              onClick={() => {
                setMode('signin');
                setError(null);
                setNotice(null);
              }}
              className={`rounded py-1.5 transition ${
                mode === 'signin'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground'
              }`}
            >
              Sign in
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('signup');
                setError(null);
                setNotice(null);
              }}
              className={`rounded py-1.5 transition ${
                mode === 'signup'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground'
              }`}
            >
              Sign up
            </button>
          </div>

          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              setError(null);
              setNotice(null);
              submitMutation.mutate();
            }}
          >
            {mode === 'signup' ? (
              <div className="space-y-1.5">
                <Label htmlFor="name">Name</Label>
                <Input
                  id="name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Ada Lovelace"
                  required
                />
              </div>
            ) : null}

            <div className="space-y-1.5">
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="you@example.com"
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="password">Password</Label>
              <Input
                id="password"
                type="password"
                minLength={8}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="Minimum 8 characters"
                required
              />
            </div>

            {error ? (
              <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {error}
              </p>
            ) : null}

            {notice ? (
              <p className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-500">
                {notice}
              </p>
            ) : null}

            <Button
              type="submit"
              className="w-full"
              disabled={submitMutation.isPending}
            >
              {mode === 'signin' ? 'Sign in' : 'Create account'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

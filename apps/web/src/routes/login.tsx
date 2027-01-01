import { useMutation, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import {
  Activity,
  Loader2,
  Lock,
  ShieldCheck,
  TerminalSquare,
} from 'lucide-react';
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

const HIGHLIGHTS = [
  {
    description:
      'Every job runs inside an isolated per-job Docker-in-Docker boundary—never sharing the host socket.',
    icon: ShieldCheck,
    title: 'Per-job DinD TLS isolation',
  },
  {
    description:
      'Follow multi-stage pipeline DAGs, live SSE log streams, and artifact downloads as steps execute.',
    icon: Activity,
    title: 'Real-time DAG & SSE logs',
  },
  {
    description:
      'AES-256-GCM envelope-encrypted secrets, Aho-Corasick log masking, and org-scoped RBAC roles.',
    icon: Lock,
    title: 'Zero-leak multi-tenancy',
  },
];

function LoginPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [canResendVerification, setCanResendVerification] = useState(false);

  const resendVerificationMutation = useMutation({
    mutationFn: async () =>
      unwrapAuthResult(
        await authClient.sendVerificationEmail({
          email: email.trim(),
        }),
      ),
    onError: (err) => {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not resend verification email',
      );
    },
    onSuccess: () => {
      setError(null);
      setNotice('Verification email sent. Check your inbox and spam folder.');
    },
  });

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
      const message =
        err instanceof Error ? err.message : 'Authentication failed';
      setError(message);
      if (message.toLowerCase().includes('verif')) {
        setCanResendVerification(true);
      }
    },
    onSuccess: async (kind) => {
      setError(null);
      await queryClient.invalidateQueries();
      if (kind === 'signup') {
        setCanResendVerification(true);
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
    <div className="bg-ambient-glow grid min-h-screen bg-background lg:grid-cols-2">
      <div className="bg-dot-grid relative hidden flex-col justify-between border-r border-border/80 bg-sidebar/50 p-12 lg:flex">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-primary to-indigo-500 text-primary-foreground shadow-md shadow-primary/30">
            <TerminalSquare className="h-5 w-5" />
          </div>
          <span className="text-base font-semibold tracking-tight">
            Umbra CI
          </span>
        </div>

        <div className="max-w-md space-y-8">
          <div className="space-y-3">
            <span className="inline-flex items-center rounded-full border border-primary/30 bg-primary/10 px-3 py-1 font-mono text-xs font-medium text-primary">
              Distributed CI Platform
            </span>
            <h1 className="text-3xl font-semibold tracking-tight text-foreground">
              Fast, isolated pipelines built for engineering teams.
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground">
              Connect GitHub repositories, orchestrate DAG workflows across
              self-hosted or ephemeral EC2 runners, and stream masked logs in
              real time.
            </p>
          </div>

          <div className="space-y-4">
            {HIGHLIGHTS.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="flex items-start gap-3.5 rounded-xl border border-border/60 bg-card/60 p-3.5 backdrop-blur-sm"
                >
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/12 text-primary">
                    <Icon className="h-4 w-4" />
                  </div>
                  <div>
                    <p className="text-sm font-medium text-foreground">
                      {item.title}
                    </p>
                    <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                      {item.description}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <p className="font-mono text-xs text-muted-foreground">
          Umbra Control Plane · Multi-tenant CI
        </p>
      </div>

      <div className="flex items-center justify-center px-4 py-12">
        <Card className="w-full max-w-md border-border/80 bg-card/95 shadow-xl shadow-black/20 backdrop-blur">
          <CardHeader className="space-y-1.5">
            <div className="mb-2 flex items-center gap-2 lg:hidden">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-primary to-indigo-500 text-primary-foreground shadow-sm shadow-primary/30">
                <TerminalSquare className="h-4 w-4" />
              </div>
              <span className="text-base font-semibold">Umbra CI</span>
            </div>
            <CardTitle className="text-xl tracking-tight">
              {mode === 'signin'
                ? 'Welcome back'
                : 'Create your Umbra account'}
            </CardTitle>
            <CardDescription>
              {mode === 'signin'
                ? 'Sign in with your email and password to access your workspaces.'
                : 'Get started with isolated pipelines and encrypted secrets.'}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="mb-5 grid grid-cols-2 rounded-lg border border-border/70 bg-muted/60 p-1 text-xs font-medium">
              <button
                type="button"
                onClick={() => {
                  setMode('signin');
                  setError(null);
                  setNotice(null);
                }}
                className={`rounded-md py-1.5 transition ${
                  mode === 'signin'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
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
                className={`rounded-md py-1.5 transition ${
                  mode === 'signup'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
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
                  <Label htmlFor="name">Full name</Label>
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
                <Label htmlFor="email">Work email</Label>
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
                <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  {error}
                </p>
              ) : null}

              {notice ? (
                <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-400">
                  {notice}
                </p>
              ) : null}

              {canResendVerification && email.trim() ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-full text-xs"
                  disabled={resendVerificationMutation.isPending}
                  onClick={() => resendVerificationMutation.mutate()}
                >
                  {resendVerificationMutation.isPending
                    ? 'Sending verification email...'
                    : 'Resend verification email'}
                </Button>
              ) : null}

              <Button
                type="submit"
                className="w-full shadow-sm shadow-primary/20"
                disabled={submitMutation.isPending}
              >
                {submitMutation.isPending ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : null}
                {mode === 'signin' ? 'Sign in' : 'Create account'}
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

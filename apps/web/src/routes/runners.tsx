import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import {
  Ban,
  Check,
  Copy,
  Cpu,
  Globe,
  KeyRound,
  Shield,
} from 'lucide-react';
import { useState } from 'react';

import { formatTimestamp, StatusBadge } from '#/components/status-badge';
import { Button } from '#/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '#/components/ui/card';
import { api, type IssuedRegistrationToken, type RunnerSummary } from '#/lib/api';
import { authClient } from '#/lib/auth-client';

export const Route = createFileRoute('/runners')({
  component: RunnersPage,
});

function RunnerTable({
  onRevoke,
  revokingId,
  runners,
}: {
  onRevoke: (runnerId: string) => void;
  revokingId: string | null;
  runners: RunnerSummary[];
}) {
  if (runners.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
        No runners registered yet. Issue a single-use registration token above
        to attach a runner host.
      </div>
    );
  }

  return (
    <div className="overflow-x-auto rounded-lg border border-border bg-card">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
          <tr>
            <th className="px-4 py-2.5 font-medium">Runner</th>
            <th className="px-4 py-2.5 font-medium">Status</th>
            <th className="px-4 py-2.5 font-medium">Provider / Isolation</th>
            <th className="px-4 py-2.5 font-medium">Labels</th>
            <th className="px-4 py-2.5 font-medium">Last heartbeat</th>
            <th className="px-4 py-2.5 text-right font-medium">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {runners.map((runner) => {
            const isRevoked = runner.revokedAt !== null;
            return (
              <tr key={runner.id} className="hover:bg-accent/25">
                <td className="px-4 py-3">
                  <p className="font-mono text-xs font-semibold">
                    {runner.name}
                  </p>
                  <p className="font-mono text-[11px] text-muted-foreground">
                    {runner.id.slice(0, 8)}
                    {runner.isOneShot ? ' · one-shot' : ''}
                  </p>
                </td>
                <td className="px-4 py-3">
                  {isRevoked ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-red-500/30 bg-red-500/10 px-2.5 py-0.5 text-xs font-medium text-red-500">
                      Revoked
                    </span>
                  ) : (
                    <StatusBadge status={runner.status} />
                  )}
                </td>
                <td className="px-4 py-3 font-mono text-xs">
                  <span className="rounded bg-muted px-1.5 py-0.5">
                    {runner.provider}
                  </span>{' '}
                  <span className="rounded bg-muted px-1.5 py-0.5">
                    {runner.isolationTier}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <div className="flex max-w-xs flex-wrap gap-1">
                    {runner.labels.map((label) => (
                      <span
                        key={label}
                        className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                      >
                        {label}
                      </span>
                    ))}
                  </div>
                </td>
                <td className="px-4 py-3 text-xs text-muted-foreground">
                  {formatTimestamp(runner.lastHeartbeatAt)}
                </td>
                <td className="px-4 py-3 text-right">
                  {isRevoked ? (
                    <span className="text-xs text-muted-foreground">—</span>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={revokingId === runner.id}
                      onClick={() => onRevoke(runner.id)}
                    >
                      <Ban className="mr-1 h-3.5 w-3.5 text-destructive" />
                      Revoke
                    </Button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function RunnersPage() {
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<'organization' | 'global'>('organization');
  const [issuedToken, setIssuedToken] =
    useState<IssuedRegistrationToken | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const { data: session } = authClient.useSession();
  const activeOrgId = session?.session.activeOrganizationId;
  const isPlatformAdmin = session?.user.role === 'admin';

  const orgRunnersQuery = useQuery({
    enabled: Boolean(activeOrgId) && scope === 'organization',
    queryFn: () => api.listRunners(),
    queryKey: ['runners', activeOrgId],
    refetchInterval: 10_000,
  });

  const globalRunnersQuery = useQuery({
    enabled: isPlatformAdmin && scope === 'global',
    queryFn: () => api.listGlobalRunners(),
    queryKey: ['global-runners'],
    refetchInterval: 10_000,
  });

  const issueTokenMutation = useMutation({
    mutationFn: () =>
      scope === 'global'
        ? api.createGlobalRegistrationToken()
        : api.createRegistrationToken(),
    onError: (err) => {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not issue registration token',
      );
    },
    onSuccess: (data) => {
      setError(null);
      setIssuedToken(data);
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (runnerId: string) => {
      setRevokingId(runnerId);
      return scope === 'global'
        ? api.revokeGlobalRunner(runnerId)
        : api.revokeRunner(runnerId);
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : 'Could not revoke runner');
    },
    onSettled: () => {
      setRevokingId(null);
    },
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({
        queryKey: scope === 'global' ? ['global-runners'] : ['runners'],
      });
    },
  });

  const copyCommand = async () => {
    if (!issuedToken) {
      return;
    }
    const cmd = `UMBRA_GATEWAY_URL=https://gateway.example.com UMBRA_REGISTRATION_TOKEN=${issuedToken.token} ci-agent`;
    await navigator.clipboard.writeText(cmd);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  if (!activeOrgId && scope === 'organization') {
    return (
      <Card>
        <CardHeader>
          <CardTitle>No active organization</CardTitle>
          <CardDescription>
            Select an organization in the sidebar to manage its runners.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const activeRunners =
    scope === 'global'
      ? (globalRunnersQuery.data ?? [])
      : (orgRunnersQuery.data ?? []);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Runners</h1>
          <p className="text-sm text-muted-foreground">
            Self-hosted DinD runners (`dind-sysbox`, `dind-rootless`) and
            ephemeral EC2 fleet instances (`dind-vm`).
          </p>
        </div>

        <Button
          type="button"
          size="sm"
          onClick={() => issueTokenMutation.mutate()}
          disabled={issueTokenMutation.isPending}
        >
          <KeyRound className="mr-1.5 h-3.5 w-3.5" />
          Issue registration token
        </Button>
      </div>

      {isPlatformAdmin ? (
        <div className="flex gap-1 border-b border-border">
          <button
            type="button"
            onClick={() => {
              setScope('organization');
              setIssuedToken(null);
            }}
            className={`inline-flex items-center gap-2 border-b-2 px-4 py-2 text-sm font-medium ${
              scope === 'organization'
                ? 'border-primary text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            <Cpu className="h-4 w-4" />
            Organization runners
          </button>
          <button
            type="button"
            onClick={() => {
              setScope('global');
              setIssuedToken(null);
            }}
            className={`inline-flex items-center gap-2 border-b-2 px-4 py-2 text-sm font-medium ${
              scope === 'global'
                ? 'border-primary text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            <Globe className="h-4 w-4" />
            Global fleet (Admin)
          </button>
        </div>
      ) : null}

      {error ? (
        <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {issuedToken ? (
        <Card className="border-primary/40">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <Shield className="h-4 w-4 text-primary" />
              Single-use registration token issued
            </CardTitle>
            <CardDescription>
              Shown once — expires {formatTimestamp(issuedToken.expiresAt)}.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex items-center justify-between gap-2 rounded-md bg-zinc-950 px-3 py-2.5 font-mono text-xs text-zinc-100">
              <code className="overflow-x-auto">
                UMBRA_GATEWAY_URL=https://gateway.example.com
                UMBRA_REGISTRATION_TOKEN={issuedToken.token} ci-agent
              </code>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="shrink-0"
                onClick={() => {
                  copyCommand().catch(() => null);
                }}
              >
                {copied ? (
                  <Check className="mr-1 h-3.5 w-3.5 text-emerald-500" />
                ) : (
                  <Copy className="mr-1 h-3.5 w-3.5" />
                )}
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      <RunnerTable
        runners={activeRunners}
        revokingId={revokingId}
        onRevoke={(runnerId) => revokeMutation.mutate(runnerId)}
      />
    </div>
  );
}

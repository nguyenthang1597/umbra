import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { Bell, ChevronDown, ChevronRight, Plus, Send, Trash2 } from 'lucide-react';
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
import {
  api,
  type NotificationChannel,
  type NotificationChannelKind,
  type NotificationDelivery,
  type NotificationEvent,
  type ProjectSummary,
} from '#/lib/api';
import { usePermissions } from '#/lib/permissions';

export const Route = createFileRoute('/notifications')({
  component: NotificationsPage,
});

const ALL_EVENTS: { id: NotificationEvent; label: string }[] = [
  { id: 'pipeline.failed', label: 'Pipeline failed' },
  { id: 'pipeline.recovered', label: 'Pipeline recovered' },
  { id: 'pipeline.succeeded', label: 'Pipeline succeeded' },
  { id: 'pipeline.canceled', label: 'Pipeline canceled' },
];

const DELIVERY_STATUS_STYLE: Record<NotificationDelivery['status'], string> = {
  DELIVERED: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400',
  FAILED: 'border-destructive/30 bg-destructive/10 text-destructive',
  PENDING: 'border-amber-500/30 bg-amber-500/10 text-amber-400',
};

function ChannelDeliveriesPanel({ channelId }: { channelId: string }) {
  const deliveriesQuery = useQuery({
    queryFn: () => api.listNotificationDeliveries(channelId),
    queryKey: ['notification-deliveries', channelId],
    refetchInterval: 5000,
  });

  const deliveries = deliveriesQuery.data ?? [];
  if (deliveriesQuery.isLoading) {
    return (
      <p className="px-5 py-3 text-xs text-muted-foreground">
        Loading deliveries...
      </p>
    );
  }
  if (deliveries.length === 0) {
    return (
      <p className="px-5 py-3 text-xs text-muted-foreground">
        No deliveries yet. Click Test to send a synthetic ping.
      </p>
    );
  }
  return (
    <div className="divide-y divide-border/60 border-t border-border/70 bg-muted/15">
      {deliveries.map((item) => (
        <div
          key={item.id}
          className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${DELIVERY_STATUS_STYLE[item.status]}`}
            >
              {item.status}
            </span>
            <span className="font-mono text-foreground">{item.event}</span>
            {item.lastStatusCode ? (
              <span className="font-mono text-muted-foreground">
                HTTP {item.lastStatusCode}
              </span>
            ) : null}
            <span className="text-muted-foreground">
              {item.attempts} attempt{item.attempts === 1 ? '' : 's'}
            </span>
            {item.lastError ? (
              <span className="text-destructive">{item.lastError}</span>
            ) : null}
          </div>
          <span className="text-[11px] text-muted-foreground">
            {new Date(item.createdAt).toLocaleString()}
          </span>
        </div>
      ))}
    </div>
  );
}

function ChannelCard({
  canManage,
  channel,
  onDelete,
  onTest,
  onToggleEnabled,
  projectName,
  testing,
}: {
  canManage: boolean;
  channel: NotificationChannel;
  onDelete: () => void;
  onTest: () => void;
  onToggleEnabled: () => void;
  projectName: string | null;
  testing: boolean;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="overflow-hidden rounded-xl border border-border/80 bg-card/90 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">{channel.name}</span>
            <span className="rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] uppercase text-muted-foreground">
              {channel.kind}
            </span>
            <span className="rounded border border-border/70 bg-background/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">
              {projectName ?? 'All projects'}
            </span>
            {channel.hasSecret ? (
              <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                HMAC signed
              </span>
            ) : null}
            {channel.enabled ? null : (
              <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                Disabled
              </span>
            )}
          </div>
          <p className="truncate font-mono text-xs text-muted-foreground">
            {channel.url}
          </p>
          <div className="flex flex-wrap gap-1 pt-0.5">
            {channel.events.map((event) => (
              <span
                key={event}
                className="rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] text-primary"
              >
                {event}
              </span>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 text-xs"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? (
              <ChevronDown className="mr-1 h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="mr-1 h-3.5 w-3.5" />
            )}
            Deliveries
          </Button>
          {canManage ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                disabled={testing}
                onClick={onTest}
              >
                <Send className="mr-1 h-3.5 w-3.5" />
                Test
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                onClick={onToggleEnabled}
              >
                {channel.enabled ? 'Disable' : 'Enable'}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 text-xs text-destructive hover:text-destructive"
                onClick={onDelete}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </>
          ) : null}
        </div>
      </div>
      {expanded ? <ChannelDeliveriesPanel channelId={channel.id} /> : null}
    </div>
  );
}

function CreateChannelCard({
  error,
  onCreated,
  pending,
  projects,
}: {
  error: string | null;
  onCreated: (input: {
    events: NotificationEvent[];
    kind: NotificationChannelKind;
    name: string;
    projectId: string | null;
    secret?: string;
    url: string;
  }) => void;
  pending: boolean;
  projects: ProjectSummary[];
}) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<NotificationChannelKind>('slack');
  const [url, setUrl] = useState('');
  const [projectId, setProjectId] = useState('');
  const [secret, setSecret] = useState('');
  const [events, setEvents] = useState<NotificationEvent[]>([
    'pipeline.failed',
    'pipeline.recovered',
  ]);

  const toggleEvent = (eventId: NotificationEvent) => {
    setEvents((prev) =>
      prev.includes(eventId)
        ? prev.filter((item) => item !== eventId)
        : [...prev, eventId],
    );
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Add notification channel</CardTitle>
        <CardDescription>
          Send Slack, Discord, or HMAC-SHA256 signed webhook alerts on pipeline
          outcomes.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (events.length === 0) {
              return;
            }
            onCreated({
              events,
              kind,
              name: name.trim(),
              projectId: projectId || null,
              secret: secret.trim() || undefined,
              url: url.trim(),
            });
            setName('');
            setUrl('');
            setSecret('');
          }}
        >
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="channel-name">Name</Label>
              <Input
                id="channel-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="#ci-alerts"
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="channel-kind">Channel type</Label>
              <select
                id="channel-kind"
                value={kind}
                onChange={(event) =>
                  setKind(event.target.value as NotificationChannelKind)
                }
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="slack">Slack incoming webhook</option>
                <option value="discord">Discord webhook</option>
                <option value="webhook">Generic signed webhook</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="channel-project">Scope</Label>
              <select
                id="channel-project"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="">All projects in organization</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="channel-url">Webhook URL</Label>
              <Input
                id="channel-url"
                type="url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://hooks.slack.com/services/..."
                className="font-mono text-xs"
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="channel-secret">
                Signing secret (optional, write-only)
              </Label>
              <Input
                id="channel-secret"
                type="password"
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
                placeholder="Used for X-Umbra-Signature-256"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>Trigger events</Label>
            <div className="flex flex-wrap gap-2">
              {ALL_EVENTS.map((item) => {
                const selected = events.includes(item.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => toggleEvent(item.id)}
                    className={`rounded-md border px-2.5 py-1 text-xs font-medium transition ${
                      selected
                        ? 'border-primary bg-primary/15 text-primary'
                        : 'border-border bg-background text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>

          {error ? <p className="text-xs text-destructive">{error}</p> : null}

          <Button type="submit" size="sm" disabled={pending || events.length === 0}>
            <Plus className="mr-1.5 h-4 w-4" />
            Create channel
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

function NotificationsPage() {
  const queryClient = useQueryClient();
  const { activeOrgId, can } = usePermissions();
  const canManage = can({ notification: ['manage'] });

  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const channelsQuery = useQuery({
    enabled: Boolean(activeOrgId),
    queryFn: () => api.listNotificationChannels(),
    queryKey: ['notification-channels', activeOrgId],
  });

  const projectsQuery = useQuery({
    enabled: Boolean(activeOrgId),
    queryFn: () => api.listProjects(),
    queryKey: ['projects', activeOrgId],
  });

  const invalidate = async () => {
    await queryClient.invalidateQueries({
      queryKey: ['notification-channels', activeOrgId],
    });
  };

  const createMutation = useMutation({
    mutationFn: api.createNotificationChannel,
    onError: (err) => {
      setFormError(
        err instanceof Error ? err.message : 'Could not create channel',
      );
    },
    onSuccess: async () => {
      setFormError(null);
      await invalidate();
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({
      channelId,
      enabled,
    }: {
      channelId: string;
      enabled: boolean;
    }) => api.updateNotificationChannel(channelId, { enabled }),
    onSuccess: invalidate,
  });

  const deleteMutation = useMutation({
    mutationFn: api.deleteNotificationChannel,
    onSuccess: invalidate,
  });

  const testMutation = useMutation({
    mutationFn: api.testNotificationChannel,
    onSuccess: async (_res, channelId) => {
      setNotice('Test notification queued for delivery.');
      await queryClient.invalidateQueries({
        queryKey: ['notification-deliveries', channelId],
      });
    },
  });

  const projects = projectsQuery.data ?? [];
  const projectNames = new Map(projects.map((p) => [p.id, p.name]));
  const channels = channelsQuery.data ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Notifications</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Alert your team on Slack, Discord, or signed webhooks when pipelines
          fail or recover.
        </p>
      </div>

      {notice ? (
        <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2 text-xs text-emerald-400">
          {notice}
        </p>
      ) : null}

      {canManage ? (
        <CreateChannelCard
          projects={projects}
          pending={createMutation.isPending}
          error={formError}
          onCreated={(input) => {
            setFormError(null);
            createMutation.mutate(input);
          }}
        />
      ) : (
        <p className="rounded-lg border border-border bg-muted/30 px-4 py-2.5 text-xs text-muted-foreground">
          Only organization admins and owners can manage notification channels.
        </p>
      )}

      <div className="space-y-3">
        {channels.length === 0 ? (
          <div className="rounded-xl border border-border/80 bg-card/90 p-8 text-center text-sm text-muted-foreground">
            <Bell className="mx-auto mb-2 h-7 w-7 text-muted-foreground/70" />
            {channelsQuery.isLoading
              ? 'Loading channels...'
              : 'No notification channels configured yet.'}
          </div>
        ) : (
          channels.map((channel) => (
            <ChannelCard
              key={channel.id}
              channel={channel}
              projectName={
                channel.projectId
                  ? (projectNames.get(channel.projectId) ?? null)
                  : null
              }
              canManage={canManage}
              testing={
                testMutation.isPending && testMutation.variables === channel.id
              }
              onTest={() => {
                setNotice(null);
                testMutation.mutate(channel.id);
              }}
              onToggleEnabled={() =>
                updateMutation.mutate({
                  channelId: channel.id,
                  enabled: !channel.enabled,
                })
              }
              onDelete={() => deleteMutation.mutate(channel.id)}
            />
          ))
        )}
      </div>
    </div>
  );
}

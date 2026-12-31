import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import {
  ArrowLeft,
  GitBranch,
  GitCommitHorizontal,
  KeyRound,
  Play,
  Plus,
  RefreshCw,
  Settings,
  Trash2,
  Workflow,
} from 'lucide-react';
import { useState } from 'react';

import {
  formatDuration,
  shortRef,
  shortSha,
  StatusBadge,
  TrustBadge,
} from '#/components/status-badge';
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
import { api } from '#/lib/api';

export const Route = createFileRoute('/projects/$projectId')({
  component: ProjectDetailPage,
});

type TabKey = 'pipelines' | 'secrets' | 'settings';

function ProjectDetailPage() {
  const { projectId } = Route.useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<TabKey>('pipelines');
  const [triggerRef, setTriggerRef] = useState('');
  const [triggerError, setTriggerError] = useState<string | null>(null);

  const [secretKey, setSecretKey] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [rotatingKey, setRotatingKey] = useState<string | null>(null);
  const [rotateValue, setRotateValue] = useState('');
  const [secretError, setSecretError] = useState<string | null>(null);

  const [editName, setEditName] = useState('');
  const [editBranch, setEditBranch] = useState('');
  const [settingsError, setSettingsError] = useState<string | null>(null);

  const projectQuery = useQuery({
    queryFn: () => api.getProject(projectId),
    queryKey: ['project', projectId],
  });

  const pipelinesQuery = useQuery({
    queryFn: () => api.listPipelines(projectId),
    queryKey: ['project-pipelines', projectId],
    refetchInterval: 5000,
  });

  const secretsQuery = useQuery({
    enabled: tab === 'secrets',
    queryFn: () => api.listSecrets(projectId),
    queryKey: ['project-secrets', projectId],
  });

  const triggerMutation = useMutation({
    mutationFn: () => {
      const trimmed = triggerRef.trim();
      const normalized =
        trimmed && !trimmed.startsWith('refs/')
          ? `refs/heads/${trimmed}`
          : trimmed || undefined;
      return api.triggerPipeline(projectId, normalized);
    },
    onError: (err) => {
      setTriggerError(
        err instanceof Error ? err.message : 'Could not trigger pipeline',
      );
    },
    onSuccess: async ({ id }) => {
      setTriggerError(null);
      setTriggerRef('');
      await queryClient.invalidateQueries({
        queryKey: ['project-pipelines', projectId],
      });
      await navigate({ params: { pipelineId: id }, to: '/pipelines/$pipelineId' });
    },
  });

  const createSecretMutation = useMutation({
    mutationFn: () =>
      api.createSecret(projectId, {
        key: secretKey.trim().toUpperCase(),
        value: secretValue,
      }),
    onError: (err) => {
      setSecretError(
        err instanceof Error ? err.message : 'Could not create secret',
      );
    },
    onSuccess: async () => {
      setSecretKey('');
      setSecretValue('');
      setSecretError(null);
      await queryClient.invalidateQueries({
        queryKey: ['project-secrets', projectId],
      });
    },
  });

  const rotateSecretMutation = useMutation({
    mutationFn: ({ key, value }: { key: string; value: string }) =>
      api.rotateSecret(projectId, key, value),
    onError: (err) => {
      setSecretError(
        err instanceof Error ? err.message : 'Could not rotate secret',
      );
    },
    onSuccess: async () => {
      setRotatingKey(null);
      setRotateValue('');
      setSecretError(null);
      await queryClient.invalidateQueries({
        queryKey: ['project-secrets', projectId],
      });
    },
  });

  const deleteSecretMutation = useMutation({
    mutationFn: (key: string) => api.deleteSecret(projectId, key),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ['project-secrets', projectId],
      });
    },
  });

  const updateProjectMutation = useMutation({
    mutationFn: () =>
      api.updateProject(projectId, {
        defaultBranch: editBranch.trim() || undefined,
        name: editName.trim() || undefined,
      }),
    onError: (err) => {
      setSettingsError(
        err instanceof Error ? err.message : 'Could not update project',
      );
    },
    onSuccess: async () => {
      setSettingsError(null);
      await queryClient.invalidateQueries({ queryKey: ['project', projectId] });
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
  });

  const deleteProjectMutation = useMutation({
    mutationFn: () => api.deleteProject(projectId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      await navigate({ to: '/' });
    },
  });

  if (projectQuery.isLoading) {
    return <p className="text-sm text-muted-foreground">Loading project...</p>;
  }

  const project = projectQuery.data;
  if (!project) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-destructive">Project not found.</p>
        <Button asChild variant="outline" size="sm">
          <Link to="/">Back to projects</Link>
        </Button>
      </div>
    );
  }

  const pipelines = pipelinesQuery.data ?? [];
  const secrets = secretsQuery.data ?? [];

  return (
    <div className="space-y-6">
      <div>
        <Link
          to="/"
          className="mb-2 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Projects
        </Link>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              {project.name}
            </h1>
            <p className="mt-0.5 font-mono text-xs text-muted-foreground">
              {project.repoUrl} · default branch{' '}
              <span className="text-foreground">{project.defaultBranch}</span>
            </p>
          </div>

          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              setTriggerError(null);
              triggerMutation.mutate();
            }}
          >
            <Input
              value={triggerRef}
              onChange={(event) => setTriggerRef(event.target.value)}
              placeholder={project.defaultBranch}
              className="h-8 w-44 font-mono text-xs"
              aria-label="Branch or tag ref"
            />
            <Button
              type="submit"
              size="sm"
              disabled={triggerMutation.isPending}
            >
              <Play className="mr-1.5 h-3.5 w-3.5" />
              Run pipeline
            </Button>
          </form>
        </div>
        {triggerError ? (
          <p className="mt-2 text-xs text-destructive">{triggerError}</p>
        ) : null}
      </div>

      <div className="flex gap-1 border-b border-border">
        {(
          [
            { icon: Workflow, id: 'pipelines', label: 'Pipelines' },
            { icon: KeyRound, id: 'secrets', label: 'Secrets' },
            { icon: Settings, id: 'settings', label: 'Settings' },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setTab(item.id);
                if (item.id === 'settings') {
                  setEditName(project.name);
                  setEditBranch(project.defaultBranch);
                }
              }}
              className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-medium transition ${
                active
                  ? 'border-primary text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              <Icon className="h-4 w-4" />
              {item.label}
            </button>
          );
        })}
      </div>

      {tab === 'pipelines' ? (
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          {pipelines.length === 0 ? (
            <div className="p-8 text-center text-sm text-muted-foreground">
              No pipelines have run yet. Push a commit with{' '}
              <code>.umbra/pipeline.yml</code> or trigger a run above.
            </div>
          ) : (
            <div className="divide-y divide-border">
              {pipelines.map((pipeline) => (
                <Link
                  key={pipeline.id}
                  to="/pipelines/$pipelineId"
                  params={{ pipelineId: pipeline.id }}
                  className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5 transition hover:bg-accent/40"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <StatusBadge status={pipeline.status} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-sm font-medium">
                        <span className="inline-flex items-center gap-1 font-mono text-xs">
                          <GitBranch className="h-3.5 w-3.5 text-muted-foreground" />
                          {shortRef(pipeline.ref)}
                        </span>
                        <span className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground">
                          <GitCommitHorizontal className="h-3.5 w-3.5" />
                          {shortSha(pipeline.commitSha)}
                        </span>
                        <TrustBadge trust={pipeline.trust} />
                      </div>
                      {pipeline.error ? (
                        <p className="mt-1 truncate text-xs text-destructive">
                          {pipeline.error}
                        </p>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex items-center gap-4 text-xs text-muted-foreground">
                    <span className="capitalize">
                      {pipeline.triggerType.replace('_', ' ')}
                    </span>
                    <span className="font-mono">
                      {formatDuration(pipeline.createdAt, pipeline.finishedAt)}
                    </span>
                    <span>{new Date(pipeline.createdAt).toLocaleString()}</span>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {tab === 'secrets' ? (
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Add encrypted secret</CardTitle>
              <CardDescription>
                Encrypted with AES-256-GCM envelope encryption. Values are
                write-only and never returned by the API.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form
                className="grid gap-3 sm:grid-cols-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  setSecretError(null);
                  createSecretMutation.mutate();
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="secret-key">Key</Label>
                  <Input
                    id="secret-key"
                    value={secretKey}
                    onChange={(event) => setSecretKey(event.target.value)}
                    placeholder="NPM_TOKEN"
                    className="font-mono"
                    required
                  />
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="secret-value">Value</Label>
                  <div className="flex gap-2">
                    <Input
                      id="secret-value"
                      type="password"
                      value={secretValue}
                      onChange={(event) => setSecretValue(event.target.value)}
                      placeholder="Secret plaintext value"
                      required
                    />
                    <Button
                      type="submit"
                      disabled={createSecretMutation.isPending}
                    >
                      <Plus className="mr-1.5 h-4 w-4" />
                      Save
                    </Button>
                  </div>
                </div>
                {secretError ? (
                  <p className="text-xs text-destructive sm:col-span-3">
                    {secretError}
                  </p>
                ) : null}
              </form>
            </CardContent>
          </Card>

          <div className="overflow-hidden rounded-lg border border-border bg-card">
            {secrets.length === 0 ? (
              <div className="p-6 text-center text-sm text-muted-foreground">
                No secrets configured for this project.
              </div>
            ) : (
              <div className="divide-y divide-border">
                {secrets.map((secret) => (
                  <div
                    key={secret.key}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                  >
                    <div>
                      <p className="font-mono text-sm font-medium">
                        {secret.key}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Updated {new Date(secret.updatedAt).toLocaleString()}
                      </p>
                    </div>
                    {rotatingKey === secret.key ? (
                      <form
                        className="flex items-center gap-2"
                        onSubmit={(event) => {
                          event.preventDefault();
                          rotateSecretMutation.mutate({
                            key: secret.key,
                            value: rotateValue,
                          });
                        }}
                      >
                        <Input
                          type="password"
                          value={rotateValue}
                          onChange={(event) =>
                            setRotateValue(event.target.value)
                          }
                          placeholder="New secret value"
                          className="h-8 w-56 text-xs"
                          required
                        />
                        <Button type="submit" size="sm">
                          Update
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setRotatingKey(null);
                            setRotateValue('');
                          }}
                        >
                          Cancel
                        </Button>
                      </form>
                    ) : (
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setRotatingKey(secret.key);
                            setRotateValue('');
                          }}
                        >
                          <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                          Rotate
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          onClick={() => deleteSecretMutation.mutate(secret.key)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {tab === 'settings' ? (
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Project settings</CardTitle>
            </CardHeader>
            <CardContent>
              <form
                className="max-w-md space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  updateProjectMutation.mutate();
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="edit-name">Project name</Label>
                  <Input
                    id="edit-name"
                    value={editName}
                    onChange={(event) => setEditName(event.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="edit-branch">Default branch</Label>
                  <Input
                    id="edit-branch"
                    value={editBranch}
                    onChange={(event) => setEditBranch(event.target.value)}
                    className="font-mono"
                  />
                </div>
                {settingsError ? (
                  <p className="text-xs text-destructive">{settingsError}</p>
                ) : null}
                <Button
                  type="submit"
                  size="sm"
                  disabled={updateProjectMutation.isPending}
                >
                  Save changes
                </Button>
              </form>
            </CardContent>
          </Card>

          <Card className="border-destructive/40">
            <CardHeader>
              <CardTitle className="text-base text-destructive">
                Danger zone
              </CardTitle>
              <CardDescription>
                Deleting this project permanently removes its pipelines, job
                history, and encrypted secrets.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => deleteProjectMutation.mutate()}
                disabled={deleteProjectMutation.isPending}
              >
                <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                Delete project
              </Button>
            </CardContent>
          </Card>
        </div>
      ) : null}
    </div>
  );
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import {
  ArrowLeft,
  Database,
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
  formatBytes,
  LiveDuration,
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
import {
  api,
  type PipelineStatus,
  type PipelineSummary,
  type SecretMetadata,
  type WorkspaceCacheSummary,
} from '#/lib/api';
import { usePermissions } from '#/lib/permissions';

export const Route = createFileRoute('/projects/$projectId')({
  component: ProjectDetailPage,
});

type TabKey = 'caches' | 'pipelines' | 'secrets' | 'settings';

function ProjectSecretsTab({
  canCreate,
  canDelete,
  canRotate,
  createPending,
  onCancelRotate,
  onCreateSubmit,
  onDelete,
  onKeyChange,
  onRotateChange,
  onRotateSubmit,
  onStartRotate,
  onValueChange,
  rotateValue,
  rotatingKey,
  secretError,
  secretKey,
  secrets,
  secretValue,
}: {
  canCreate: boolean;
  canDelete: boolean;
  canRotate: boolean;
  createPending: boolean;
  onCancelRotate: () => void;
  onCreateSubmit: () => void;
  onDelete: (key: string) => void;
  onKeyChange: (value: string) => void;
  onRotateChange: (value: string) => void;
  onRotateSubmit: (key: string) => void;
  onStartRotate: (key: string) => void;
  onValueChange: (value: string) => void;
  rotateValue: string;
  rotatingKey: string | null;
  secretError: string | null;
  secretKey: string;
  secrets: SecretMetadata[];
  secretValue: string;
}) {
  return (
    <div className="space-y-4">
      {canCreate ? (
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
                onCreateSubmit();
              }}
            >
              <div className="space-y-1.5">
                <Label htmlFor="secret-key">Key</Label>
                <Input
                  id="secret-key"
                  value={secretKey}
                  onChange={(event) => onKeyChange(event.target.value)}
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
                    onChange={(event) => onValueChange(event.target.value)}
                    placeholder="Secret plaintext value"
                    required
                  />
                  <Button type="submit" disabled={createPending}>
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
      ) : (
        <p className="rounded-lg border border-border bg-muted/30 px-4 py-2.5 text-xs text-muted-foreground">
          You have read-only access to secret names. Organization admins can add
          or rotate secrets, and owners can delete them.
        </p>
      )}

      <div className="overflow-hidden rounded-lg border border-border bg-card">
        {secrets.length === 0 ? (
          <div className="p-6 text-center text-sm text-muted-foreground">
            No secrets configured for this project.
          </div>
        ) : (
          <div className="divide-y divide-border">
            {secrets.map((secret) => (
              <SecretRow
                key={secret.key}
                secret={secret}
                canRotate={canRotate}
                canDelete={canDelete}
                isRotating={rotatingKey === secret.key}
                rotateValue={rotateValue}
                onRotateChange={onRotateChange}
                onStartRotate={() => onStartRotate(secret.key)}
                onCancelRotate={onCancelRotate}
                onRotateSubmit={() => onRotateSubmit(secret.key)}
                onDelete={() => onDelete(secret.key)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function ProjectCachesTab({
  caches,
  canDelete,
  deletingId,
  onDelete,
}: {
  caches: WorkspaceCacheSummary[];
  canDelete: boolean;
  deletingId: string | null;
  onDelete: (cacheId: string) => void;
}) {
  return (
    <div className="overflow-hidden rounded-xl border border-border/80 bg-card/90 shadow-xs">
      {caches.length === 0 ? (
        <div className="p-8 text-center text-sm text-muted-foreground">
          No workspace caches stored for this project yet. Add a{' '}
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">cache:</code>{' '}
          block to your job in{' '}
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
            .umbra/pipeline.yml
          </code>
          .
        </div>
      ) : (
        <div className="divide-y divide-border/70">
          {caches.map((entry) => (
            <div
              key={entry.id}
              className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5"
            >
              <div className="min-w-0 space-y-1">
                <p className="truncate font-mono text-xs font-medium text-foreground">
                  {entry.cacheKey}
                </p>
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono">
                    {entry.scope}
                  </span>
                  <span className="tabular-nums">
                    {formatBytes(entry.sizeBytes)}
                  </span>
                  <span>
                    Last used {new Date(entry.lastAccessedAt).toLocaleString()}
                  </span>
                </div>
              </div>
              {canDelete ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={deletingId === entry.id}
                  onClick={() => onDelete(entry.id)}
                >
                  <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                  Delete
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SecretRow({
  canDelete,
  canRotate,
  isRotating,
  onCancelRotate,
  onDelete,
  onRotateChange,
  onRotateSubmit,
  onStartRotate,
  rotateValue,
  secret,
}: {
  canDelete: boolean;
  canRotate: boolean;
  isRotating: boolean;
  onCancelRotate: () => void;
  onDelete: () => void;
  onRotateChange: (value: string) => void;
  onRotateSubmit: () => void;
  onStartRotate: () => void;
  rotateValue: string;
  secret: SecretMetadata;
}) {
  let actions: React.ReactNode = null;
  if (canRotate && isRotating) {
    actions = (
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          onRotateSubmit();
        }}
      >
        <Input
          type="password"
          value={rotateValue}
          onChange={(event) => onRotateChange(event.target.value)}
          placeholder="New secret value"
          className="h-8 w-56 text-xs"
          required
        />
        <Button type="submit" size="sm">
          Update
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancelRotate}>
          Cancel
        </Button>
      </form>
    );
  } else if (canRotate || canDelete) {
    actions = (
      <div className="flex items-center gap-2">
        {canRotate ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onStartRotate}
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            Rotate
          </Button>
        ) : null}
        {canDelete ? (
          <Button
            type="button"
            variant="destructive"
            size="sm"
            onClick={onDelete}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div>
        <p className="font-mono text-sm font-medium">{secret.key}</p>
        <p className="text-xs text-muted-foreground">
          Updated {new Date(secret.updatedAt).toLocaleString()}
        </p>
      </div>
      {actions}
    </div>
  );
}

function ProjectSettingsTab({
  canDelete,
  canUpdate,
  deletePending,
  editBranch,
  editName,
  onBranchChange,
  onDelete,
  onNameChange,
  onSave,
  savePending,
  settingsError,
}: {
  canDelete: boolean;
  canUpdate: boolean;
  deletePending: boolean;
  editBranch: string;
  editName: string;
  onBranchChange: (value: string) => void;
  onDelete: () => void;
  onNameChange: (value: string) => void;
  onSave: () => void;
  savePending: boolean;
  settingsError: string | null;
}) {
  return (
    <div className="space-y-4">
      {canUpdate ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Project settings</CardTitle>
          </CardHeader>
          <CardContent>
            <form
              className="max-w-md space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                onSave();
              }}
            >
              <div className="space-y-1.5">
                <Label htmlFor="edit-name">Project name</Label>
                <Input
                  id="edit-name"
                  value={editName}
                  onChange={(event) => onNameChange(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="edit-branch">Default branch</Label>
                <Input
                  id="edit-branch"
                  value={editBranch}
                  onChange={(event) => onBranchChange(event.target.value)}
                  className="font-mono"
                />
              </div>
              {settingsError ? (
                <p className="text-xs text-destructive">{settingsError}</p>
              ) : null}
              <Button type="submit" size="sm" disabled={savePending}>
                Save changes
              </Button>
            </form>
          </CardContent>
        </Card>
      ) : null}

      {canDelete ? (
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
              onClick={onDelete}
              disabled={deletePending}
            >
              <Trash2 className="mr-1.5 h-3.5 w-3.5" />
              Delete project
            </Button>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

const PAGE_SIZE = 20;

function ProjectPipelinesTab({
  branchFilter,
  hasMore,
  loadingMore,
  onBranchChange,
  onLoadMore,
  onStatusChange,
  onTriggerChange,
  pipelines,
  statusFilter,
  triggerFilter,
}: {
  branchFilter: string;
  hasMore: boolean;
  loadingMore: boolean;
  onBranchChange: (value: string) => void;
  onLoadMore: () => void;
  onStatusChange: (value: PipelineStatus | '') => void;
  onTriggerChange: (value: 'manual' | 'push' | 'pull_request' | '') => void;
  pipelines: PipelineSummary[];
  statusFilter: PipelineStatus | '';
  triggerFilter: 'manual' | 'push' | 'pull_request' | '';
}) {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Filter by status"
          value={statusFilter}
          onChange={(event) =>
            onStatusChange(event.target.value as PipelineStatus | '')
          }
          className="h-8 rounded-lg border border-border/80 bg-card px-2.5 text-xs text-foreground"
        >
          <option value="">All statuses</option>
          <option value="RUNNING">Running</option>
          <option value="PENDING">Pending</option>
          <option value="SUCCEEDED">Succeeded</option>
          <option value="FAILED">Failed</option>
          <option value="CANCELED">Canceled</option>
        </select>
        <select
          aria-label="Filter by trigger"
          value={triggerFilter}
          onChange={(event) =>
            onTriggerChange(
              event.target.value as 'manual' | 'push' | 'pull_request' | '',
            )
          }
          className="h-8 rounded-lg border border-border/80 bg-card px-2.5 text-xs text-foreground"
        >
          <option value="">All triggers</option>
          <option value="push">Push</option>
          <option value="pull_request">Pull request</option>
          <option value="manual">Manual</option>
        </select>
        <Input
          value={branchFilter}
          onChange={(event) => onBranchChange(event.target.value)}
          placeholder="Filter by branch or tag..."
          className="h-8 w-52 bg-card font-mono text-xs"
          aria-label="Filter by branch or tag"
        />
      </div>

      <div className="overflow-hidden rounded-xl border border-border/80 bg-card/90 shadow-xs">
        {pipelines.length === 0 ? (
          <div className="p-10 text-center text-sm text-muted-foreground">
            No matching pipelines found. Push a commit with{' '}
            <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
              .umbra/pipeline.yml
            </code>{' '}
            or trigger a run above.
          </div>
        ) : (
          <div className="divide-y divide-border/70">
            {pipelines.map((pipeline) => (
              <Link
                key={pipeline.id}
                to="/pipelines/$pipelineId"
                params={{ pipelineId: pipeline.id }}
                className="flex flex-wrap items-center justify-between gap-4 px-5 py-4 transition hover:bg-accent/35"
              >
                <div className="flex min-w-0 items-center gap-3.5">
                  <StatusBadge status={pipeline.status} />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                      <span className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-xs">
                        <GitBranch className="h-3 w-3 text-primary" />
                        {shortRef(pipeline.ref)}
                      </span>
                      <span className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground">
                        <GitCommitHorizontal className="h-3.5 w-3.5" />
                        {shortSha(pipeline.commitSha)}
                      </span>
                      <TrustBadge trust={pipeline.trust} />
                      {pipeline.concurrencyGroup ? (
                        <span className="max-w-48 truncate rounded border border-border/70 bg-background/70 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                          {pipeline.concurrencyGroup}
                        </span>
                      ) : null}
                    </div>
                    {pipeline.error ? (
                      <p className="mt-1 truncate text-xs text-destructive">
                        {pipeline.error}
                      </p>
                    ) : null}
                  </div>
                </div>
                <div className="flex items-center gap-4 text-xs text-muted-foreground">
                  <span className="rounded-md bg-muted/60 px-2 py-0.5 capitalize">
                    {pipeline.triggerType.replace('_', ' ')}
                  </span>
                  <LiveDuration
                    startedAt={pipeline.createdAt}
                    finishedAt={pipeline.finishedAt}
                    active={
                      pipeline.status === 'PENDING' ||
                      pipeline.status === 'RUNNING'
                    }
                    className="text-foreground/90"
                  />
                  <span className="hidden sm:inline">
                    {new Date(pipeline.createdAt).toLocaleString()}
                  </span>
                </div>
              </Link>
            ))}
          </div>
        )}
      </div>

      {hasMore ? (
        <div className="flex justify-center pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loadingMore}
            onClick={onLoadMore}
          >
            {loadingMore ? 'Loading...' : 'Load older pipelines'}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function ProjectHeaderCard({
  canTriggerPipeline,
  defaultBranch,
  name,
  onTriggerRefChange,
  onTriggerSubmit,
  repoUrl,
  triggerError,
  triggerPending,
  triggerRef,
}: {
  canTriggerPipeline: boolean;
  defaultBranch: string;
  name: string;
  onTriggerRefChange: (value: string) => void;
  onTriggerSubmit: () => void;
  repoUrl: string;
  triggerError: string | null;
  triggerPending: boolean;
  triggerRef: string;
}) {
  return (
    <div className="rounded-xl border border-border/80 bg-card/90 p-5 shadow-xs">
      <Link
        to="/"
        className="mb-3 inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition hover:text-foreground"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        Projects
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{name}</h1>
          <p className="mt-1 flex flex-wrap items-center gap-2 font-mono text-xs text-muted-foreground">
            <span>{repoUrl}</span>
            <span>·</span>
            <span className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/50 px-1.5 py-0.5 text-[11px] text-foreground">
              <GitBranch className="h-3 w-3 text-primary" />
              {defaultBranch}
            </span>
          </p>
        </div>

        {canTriggerPipeline ? (
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              onTriggerSubmit();
            }}
          >
            <Input
              value={triggerRef}
              onChange={(event) => onTriggerRefChange(event.target.value)}
              placeholder={defaultBranch}
              className="h-8 w-44 bg-background/80 font-mono text-xs"
              aria-label="Branch or tag ref"
            />
            <Button
              type="submit"
              size="sm"
              className="shadow-xs shadow-primary/20"
              disabled={triggerPending}
            >
              <Play className="mr-1.5 h-3.5 w-3.5" />
              Run pipeline
            </Button>
          </form>
        ) : null}
      </div>
      {triggerError ? (
        <p className="mt-3 text-xs text-destructive">{triggerError}</p>
      ) : null}
    </div>
  );
}

function ProjectDetailPage() {
  const { projectId } = Route.useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { activeOrgId, can } = usePermissions();

  const canTriggerPipeline = can({ pipeline: ['trigger'] });
  const canCreateSecret = can({ secret: ['create'] });
  const canRotateSecret = can({ secret: ['rotate'] });
  const canDeleteSecret = can({ secret: ['delete'] });
  const canUpdateProject = can({ project: ['update'] });
  const canDeleteProject = can({ project: ['delete'] });
  const canAccessSettings = canUpdateProject || canDeleteProject;

  const [tab, setTab] = useState<TabKey>('pipelines');
  const [statusFilter, setStatusFilter] = useState<PipelineStatus | ''>('');
  const [triggerFilter, setTriggerFilter] = useState<
    'manual' | 'push' | 'pull_request' | ''
  >('');
  const [branchFilter, setBranchFilter] = useState('');
  const [pipelineLimit, setPipelineLimit] = useState(PAGE_SIZE);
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
    enabled: Boolean(activeOrgId),
    queryFn: () => api.getProject(projectId),
    queryKey: ['project', activeOrgId, projectId],
    retry: false,
  });

  const hasProject = Boolean(activeOrgId && projectQuery.data);

  const pipelinesQuery = useQuery({
    enabled: hasProject,
    queryFn: () =>
      api.listPipelines(projectId, {
        branch: branchFilter || undefined,
        limit: pipelineLimit,
        status: statusFilter || undefined,
        triggerType: triggerFilter || undefined,
      }),
    queryKey: [
      'project-pipelines',
      activeOrgId,
      projectId,
      statusFilter,
      triggerFilter,
      branchFilter,
      pipelineLimit,
    ],
    refetchInterval: 5000,
  });

  const secretsQuery = useQuery({
    enabled: hasProject && tab === 'secrets',
    queryFn: () => api.listSecrets(projectId),
    queryKey: ['project-secrets', activeOrgId, projectId],
  });

  const cachesQuery = useQuery({
    enabled: hasProject && tab === 'caches',
    queryFn: () => api.listProjectCaches(projectId),
    queryKey: ['project-caches', activeOrgId, projectId],
  });

  const deleteCacheMutation = useMutation({
    mutationFn: (cacheId: string) => api.deleteProjectCache(projectId, cacheId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ['project-caches', activeOrgId, projectId],
      });
    },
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
        queryKey: ['project-pipelines', activeOrgId, projectId],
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
        queryKey: ['project-secrets', activeOrgId, projectId],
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
        queryKey: ['project-secrets', activeOrgId, projectId],
      });
    },
  });

  const deleteSecretMutation = useMutation({
    mutationFn: (key: string) => api.deleteSecret(projectId, key),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ['project-secrets', activeOrgId, projectId],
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
      await queryClient.invalidateQueries({
        queryKey: ['project', activeOrgId, projectId],
      });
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

  const project = projectQuery.isError ? undefined : projectQuery.data;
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
  const activeTab: TabKey =
    tab === 'settings' && !canAccessSettings ? 'pipelines' : tab;
  const visibleTabs: { icon: typeof Workflow; id: TabKey; label: string }[] = [
    { icon: Workflow, id: 'pipelines', label: 'Pipelines' },
    { icon: KeyRound, id: 'secrets', label: 'Secrets' },
    { icon: Database, id: 'caches', label: 'Caches' },
    ...(canAccessSettings
      ? [{ icon: Settings, id: 'settings' as const, label: 'Settings' }]
      : []),
  ];

  return (
    <div className="space-y-6">
      <ProjectHeaderCard
        name={project.name}
        repoUrl={project.repoUrl}
        defaultBranch={project.defaultBranch}
        canTriggerPipeline={canTriggerPipeline}
        triggerRef={triggerRef}
        triggerPending={triggerMutation.isPending}
        triggerError={triggerError}
        onTriggerRefChange={setTriggerRef}
        onTriggerSubmit={() => {
          setTriggerError(null);
          triggerMutation.mutate();
        }}
      />

      <div className="flex gap-1 border-b border-border">
        {visibleTabs.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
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

      {activeTab === 'pipelines' ? (
        <ProjectPipelinesTab
          pipelines={pipelines}
          statusFilter={statusFilter}
          triggerFilter={triggerFilter}
          branchFilter={branchFilter}
          hasMore={pipelines.length >= pipelineLimit}
          loadingMore={pipelinesQuery.isFetching}
          onStatusChange={(value) => {
            setStatusFilter(value);
            setPipelineLimit(PAGE_SIZE);
          }}
          onTriggerChange={(value) => {
            setTriggerFilter(value);
            setPipelineLimit(PAGE_SIZE);
          }}
          onBranchChange={(value) => {
            setBranchFilter(value);
            setPipelineLimit(PAGE_SIZE);
          }}
          onLoadMore={() => setPipelineLimit((n) => n + PAGE_SIZE)}
        />
      ) : null}

      {activeTab === 'secrets' ? (
        <ProjectSecretsTab
          secrets={secrets}
          canCreate={canCreateSecret}
          canRotate={canRotateSecret}
          canDelete={canDeleteSecret}
          secretKey={secretKey}
          secretValue={secretValue}
          rotatingKey={rotatingKey}
          rotateValue={rotateValue}
          secretError={secretError}
          createPending={createSecretMutation.isPending}
          onKeyChange={setSecretKey}
          onValueChange={setSecretValue}
          onRotateChange={setRotateValue}
          onCreateSubmit={() => {
            setSecretError(null);
            createSecretMutation.mutate();
          }}
          onStartRotate={(key) => {
            setRotatingKey(key);
            setRotateValue('');
          }}
          onCancelRotate={() => {
            setRotatingKey(null);
            setRotateValue('');
          }}
          onRotateSubmit={(key) =>
            rotateSecretMutation.mutate({ key, value: rotateValue })
          }
          onDelete={(key) => deleteSecretMutation.mutate(key)}
        />
      ) : null}

      {activeTab === 'caches' ? (
        <ProjectCachesTab
          caches={cachesQuery.data ?? []}
          canDelete={canUpdateProject}
          deletingId={
            deleteCacheMutation.isPending
              ? (deleteCacheMutation.variables ?? null)
              : null
          }
          onDelete={(cacheId) => deleteCacheMutation.mutate(cacheId)}
        />
      ) : null}

      {activeTab === 'settings' ? (
        <ProjectSettingsTab
          canUpdate={canUpdateProject}
          canDelete={canDeleteProject}
          editName={editName}
          editBranch={editBranch}
          settingsError={settingsError}
          savePending={updateProjectMutation.isPending}
          deletePending={deleteProjectMutation.isPending}
          onNameChange={setEditName}
          onBranchChange={setEditBranch}
          onSave={() => updateProjectMutation.mutate()}
          onDelete={() => deleteProjectMutation.mutate()}
        />
      ) : null}
    </div>
  );
}

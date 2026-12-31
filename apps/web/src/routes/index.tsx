import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import {
  ArrowRight,
  Cpu,
  ExternalLink,
  FolderGit2,
  GitBranch,
  Plus,
  Settings2,
  X,
} from 'lucide-react';
import { useState } from 'react';

import { RepoCombobox } from '#/components/repo-combobox';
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
import { api, type GitHubInstallation } from '#/lib/api';
import { usePermissions } from '#/lib/permissions';

interface OverviewSearch {
  account?: string;
  github?: 'already_linked' | 'error' | 'linked';
  reason?: string;
}

const parseOverviewSearch = (
  search: Record<string, unknown>,
): OverviewSearch => {
  const result: OverviewSearch = {};
  if (
    search.github === 'linked' ||
    search.github === 'already_linked' ||
    search.github === 'error'
  ) {
    result.github = search.github;
  }
  if (typeof search.account === 'string' && search.account) {
    result.account = search.account;
  }
  if (typeof search.reason === 'string' && search.reason) {
    result.reason = search.reason;
  }
  return result;
};

const getGitHubNotice = (
  search: OverviewSearch,
): { message: string; tone: 'error' | 'info' | 'success' } | null => {
  if (search.github === 'linked') {
    const label = search.account ? ` for ${search.account}` : '';
    return {
      message: `GitHub App linked${label}. You can now connect a repository.`,
      tone: 'success',
    };
  }
  if (search.github === 'already_linked') {
    const label = search.account ? ` (${search.account})` : '';
    return {
      message: `That GitHub installation${label} is already linked to this organization.`,
      tone: 'info',
    };
  }
  if (search.github === 'error') {
    return {
      message: search.reason ?? 'Could not link GitHub App installation.',
      tone: 'error',
    };
  }
  return null;
};

const NOTICE_STYLES = {
  error: 'border-destructive/40 bg-destructive/10 text-destructive',
  info: 'border-amber-500/40 bg-amber-500/10 text-amber-300',
  success: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
} as const;

export const Route = createFileRoute('/')({
  component: ProjectsOverviewPage,
  validateSearch: parseOverviewSearch,
});

const getConfigureUrl = (inst: GitHubInstallation): string =>
  inst.configureUrl ??
  `https://github.com/settings/installations/${inst.installationId}`;

function OverviewStats({
  canCreateProject,
  installations,
  onlineRunners,
  projectCount,
  runnerCount,
}: {
  canCreateProject: boolean;
  installations: GitHubInstallation[];
  onlineRunners: number;
  projectCount: number;
  runnerCount: number;
}) {
  return (
    <div
      className={`grid gap-4 ${canCreateProject ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}
    >
      <Card className="border-border/80 bg-card/90 py-5">
        <CardHeader className="pb-0">
          <div className="flex items-center justify-between">
            <CardDescription className="text-xs font-medium">
              Projects
            </CardDescription>
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/12 text-primary">
              <FolderGit2 className="h-3.5 w-3.5" />
            </div>
          </div>
          <CardTitle className="mt-1 font-mono text-3xl tracking-tight tabular-nums">
            {projectCount}
          </CardTitle>
        </CardHeader>
      </Card>
      <Card className="border-border/80 bg-card/90 py-5">
        <CardHeader className="pb-0">
          <div className="flex items-center justify-between">
            <CardDescription className="text-xs font-medium">
              Online org runners
            </CardDescription>
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-emerald-500/12 text-emerald-500">
              <Cpu className="h-3.5 w-3.5" />
            </div>
          </div>
          <CardTitle className="mt-1 font-mono text-3xl tracking-tight tabular-nums">
            {onlineRunners}
            <span className="text-lg font-normal text-muted-foreground">
              {' '}
              / {runnerCount}
            </span>
          </CardTitle>
        </CardHeader>
      </Card>
      {canCreateProject ? (
        <Card className="border-border/80 bg-card/90 py-5">
          <CardHeader className="pb-0">
            <div className="flex items-center justify-between">
              <CardDescription className="text-xs font-medium">
                GitHub installations
              </CardDescription>
              <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-violet-500/12 text-violet-400">
                <GitBranch className="h-3.5 w-3.5" />
              </div>
            </div>
            <CardTitle className="mt-1 font-mono text-3xl tracking-tight tabular-nums">
              {installations.length}
            </CardTitle>
            {installations.length > 0 ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {installations.map((inst) => (
                  <a
                    key={inst.id}
                    href={getConfigureUrl(inst)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-2 py-0.5 font-mono text-[11px] text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
                  >
                    @{inst.accountLogin}
                    <ExternalLink className="h-2.5 w-2.5" />
                  </a>
                ))}
              </div>
            ) : null}
          </CardHeader>
        </Card>
      ) : null}
    </div>
  );
}

function OverviewHeaderActions({
  canCreateProject,
  canLinkGitHub,
  linkingGitHub,
  onLinkGitHub,
  onToggleCreate,
  primaryConfigureUrl,
}: {
  canCreateProject: boolean;
  canLinkGitHub: boolean;
  linkingGitHub: boolean;
  onLinkGitHub: () => void;
  onToggleCreate: () => void;
  primaryConfigureUrl: string | null;
}) {
  if (!canLinkGitHub && !canCreateProject) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      {canLinkGitHub && primaryConfigureUrl ? (
        <Button asChild variant="outline" size="sm">
          <a
            href={primaryConfigureUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            <Settings2 className="mr-1.5 h-3.5 w-3.5" />
            Configure on GitHub
          </a>
        </Button>
      ) : null}
      {canLinkGitHub ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onLinkGitHub}
          disabled={linkingGitHub}
        >
          <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
          Link GitHub App
        </Button>
      ) : null}
      {canCreateProject ? (
        <Button type="button" size="sm" onClick={onToggleCreate}>
          <Plus className="mr-1.5 h-4 w-4" />
          New project
        </Button>
      ) : null}
    </div>
  );
}

function ProjectsOverviewPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const search = Route.useSearch();
  const githubNotice = getGitHubNotice(search);

  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [autoFilledName, setAutoFilledName] = useState('');
  const [repository, setRepository] = useState('');
  const [installationId, setInstallationId] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const { activeOrgId, can } = usePermissions();
  const canCreateProject = can({ project: ['create'] });
  const canLinkGitHub = can({ organization: ['update'] });

  const projectsQuery = useQuery({
    enabled: Boolean(activeOrgId),
    queryFn: () => api.listProjects(),
    queryKey: ['projects', activeOrgId],
  });

  const runnersQuery = useQuery({
    enabled: Boolean(activeOrgId),
    queryFn: () => api.listRunners(),
    queryKey: ['runners', activeOrgId],
    refetchInterval: 10_000,
  });

  const installationsQuery = useQuery({
    enabled: Boolean(activeOrgId) && canCreateProject,
    queryFn: () => api.listInstallations(),
    queryKey: ['github-installations', activeOrgId],
  });

  const createProjectMutation = useMutation({
    mutationFn: () =>
      api.createProject({
        installationId,
        name: name.trim(),
        repository: repository.trim(),
      }),
    onError: (err) => {
      setFormError(
        err instanceof Error ? err.message : 'Could not create project',
      );
    },
    onSuccess: async () => {
      setShowCreate(false);
      setName('');
      setAutoFilledName('');
      setRepository('');
      setFormError(null);
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
  });

  const linkGitHubMutation = useMutation({
    mutationFn: () => api.getGitHubInstallUrl(),
    onError: (err) => {
      setFormError(
        err instanceof Error ? err.message : 'GitHub App is not configured',
      );
    },
    onSuccess: ({ connectUrl, url }) => {
      globalThis.location.assign(connectUrl || url);
    },
  });

  if (!activeOrgId) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Select or create an organization</CardTitle>
          <CardDescription>
            Every project, secret, pipeline, and organization runner is strictly
            isolated to an active organization. Use the sidebar switcher to
            select or create one.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const projects = projectsQuery.data ?? [];
  const runners = runnersQuery.data ?? [];
  const installations = installationsQuery.data ?? [];
  const onlineRunners = runners.filter(
    (runner) => runner.status === 'ONLINE' && runner.revokedAt === null,
  ).length;

  let projectsSection = (
    <div className="grid gap-4 md:grid-cols-2">
      {projects.map((project) => (
        <Link
          key={project.id}
          to="/projects/$projectId"
          params={{ projectId: project.id }}
          className="group relative block overflow-hidden rounded-xl border border-border/80 bg-card/90 p-5 shadow-xs transition duration-150 hover:-translate-y-0.5 hover:border-primary/50 hover:shadow-md hover:shadow-primary/5"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-3">
              <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-muted/60 text-muted-foreground transition group-hover:border-primary/30 group-hover:bg-primary/10 group-hover:text-primary">
                <FolderGit2 className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <h2 className="truncate text-base font-semibold tracking-tight transition group-hover:text-primary">
                  {project.name}
                </h2>
                <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                  {project.repoUrl}
                </p>
              </div>
            </div>
            <ArrowRight className="mt-1 h-4 w-4 shrink-0 text-muted-foreground transition group-hover:translate-x-0.5 group-hover:text-primary" />
          </div>
          <div className="mt-4 flex items-center justify-between border-t border-border/60 pt-3 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-muted/50 px-2 py-0.5 font-mono text-[11px] text-foreground/90">
              <GitBranch className="h-3 w-3 text-primary" />
              {project.defaultBranch}
            </span>
            <span>
              Updated {new Date(project.updatedAt).toLocaleDateString()}
            </span>
          </div>
        </Link>
      ))}
    </div>
  );
  if (projectsQuery.isLoading) {
    projectsSection = (
      <p className="text-sm text-muted-foreground">Loading projects...</p>
    );
  } else if (projects.length === 0) {
    projectsSection = (
      <Card className="border-dashed">
        <CardContent className="py-10 text-center">
          <FolderGit2 className="mx-auto mb-2 h-8 w-8 text-muted-foreground" />
          <p className="text-sm font-medium">No projects yet</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {canCreateProject
              ? 'Link a GitHub App installation and connect your first repository to start running pipelines.'
              : 'Ask an organization admin or owner to connect a repository to start running pipelines.'}
          </p>
        </CardContent>
      </Card>
    );
  }

  const primaryConfigureUrl = installations[0]
    ? getConfigureUrl(installations[0])
    : null;
  const selectedInstallation = installations.find(
    (inst) => inst.id === installationId,
  );
  const connectedRepoUrls = new Set(projects.map((project) => project.repoUrl));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Projects</h1>
          <p className="text-sm text-muted-foreground">
            Repositories connected to Umbra CI pipelines and encrypted secrets.
          </p>
        </div>
        <OverviewHeaderActions
          canCreateProject={canCreateProject}
          canLinkGitHub={canLinkGitHub}
          linkingGitHub={linkGitHubMutation.isPending}
          primaryConfigureUrl={primaryConfigureUrl}
          onLinkGitHub={() => linkGitHubMutation.mutate()}
          onToggleCreate={() => {
            setFormError(null);
            if (!installationId && installations[0]) {
              setInstallationId(installations[0].id);
            }
            setShowCreate((prev) => !prev);
          }}
        />
      </div>

      {githubNotice ? (
        <div
          className={`flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${NOTICE_STYLES[githubNotice.tone]}`}
        >
          <span>{githubNotice.message}</span>
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={() => {
              navigate({ replace: true, search: {}, to: '/' }).catch(
                () => null,
              );
            }}
            className="rounded p-1 opacity-75 transition hover:opacity-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      ) : null}

      <OverviewStats
        canCreateProject={canCreateProject}
        installations={installations}
        onlineRunners={onlineRunners}
        projectCount={projects.length}
        runnerCount={runners.length}
      />

      {showCreate && canCreateProject ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Connect a repository</CardTitle>
            <CardDescription>
              Choose a linked GitHub App installation, pick a repository from
              the list (or type <code>owner/repo</code>), and name your project.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="grid gap-4 sm:grid-cols-3"
              onSubmit={(event) => {
                event.preventDefault();
                setFormError(null);
                createProjectMutation.mutate();
              }}
            >
              <div className="space-y-1.5">
                <Label htmlFor="project-install">GitHub installation</Label>
                <select
                  id="project-install"
                  value={installationId}
                  onChange={(event) => {
                    setInstallationId(event.target.value);
                    setRepository('');
                  }}
                  className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm"
                  required
                >
                  <option value="" disabled>
                    Select installation...
                  </option>
                  {installations.map((inst) => (
                    <option key={inst.id} value={inst.id}>
                      {inst.accountLogin}
                      {inst.suspendedAt ? ' (suspended)' : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="project-repo">Repository</Label>
                <RepoCombobox
                  activeOrgId={activeOrgId}
                  installationId={installationId}
                  configureUrl={
                    selectedInstallation
                      ? getConfigureUrl(selectedInstallation)
                      : primaryConfigureUrl
                  }
                  connectedRepoUrls={connectedRepoUrls}
                  value={repository}
                  onChange={setRepository}
                  onSelectRepo={(repo) => {
                    if (!name.trim() || name === autoFilledName) {
                      setName(repo.name);
                      setAutoFilledName(repo.name);
                    }
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="project-name">Project name</Label>
                <Input
                  id="project-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="api-service"
                  required
                />
              </div>
              {formError ? (
                <p className="text-xs text-destructive sm:col-span-3">
                  {formError}
                </p>
              ) : null}
              <div className="flex justify-end gap-2 sm:col-span-3">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setShowCreate(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={
                    createProjectMutation.isPending || installations.length === 0
                  }
                >
                  Create project
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      ) : null}

      {projectsSection}
    </div>
  );
}

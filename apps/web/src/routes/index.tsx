import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import {
  ArrowRight,
  Cpu,
  ExternalLink,
  FolderGit2,
  GitBranch,
  Plus,
  X,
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
import { api } from '#/lib/api';
import { authClient } from '#/lib/auth-client';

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

function ProjectsOverviewPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const search = Route.useSearch();
  const githubNotice = getGitHubNotice(search);

  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [repository, setRepository] = useState('');
  const [installationId, setInstallationId] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const { data: session } = authClient.useSession();
  const activeOrgId = session?.session.activeOrganizationId;

  const projectsQuery = useQuery({
    enabled: Boolean(activeOrgId),
    queryFn: () => api.listProjects(),
    queryKey: ['projects', activeOrgId],
  });

  const runnersQuery = useQuery({
    enabled: Boolean(activeOrgId),
    queryFn: () => api.listRunners(),
    queryKey: ['runners', activeOrgId],
  });

  const installationsQuery = useQuery({
    enabled: Boolean(activeOrgId),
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
    onSuccess: ({ url }) => {
      globalThis.location.assign(url);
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
          className="group block rounded-lg border border-border bg-card p-5 transition hover:border-primary/60 hover:bg-accent/30"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h2 className="truncate text-base font-semibold group-hover:text-primary">
                {project.name}
              </h2>
              <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
                {project.repoUrl}
              </p>
            </div>
            <ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground transition group-hover:translate-x-0.5 group-hover:text-primary" />
          </div>
          <div className="mt-4 flex items-center gap-3 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 font-mono">
              <GitBranch className="h-3 w-3" />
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
            Link a GitHub App installation and connect your first repository to
            start running pipelines.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Projects</h1>
          <p className="text-sm text-muted-foreground">
            Repositories connected to Umbra CI pipelines and encrypted secrets.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => linkGitHubMutation.mutate()}
            disabled={linkGitHubMutation.isPending}
          >
            <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
            Link GitHub App
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              setFormError(null);
              if (!installationId && installations[0]) {
                setInstallationId(installations[0].id);
              }
              setShowCreate((prev) => !prev);
            }}
          >
            <Plus className="mr-1.5 h-4 w-4" />
            New project
          </Button>
        </div>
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

      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5 text-xs">
              <FolderGit2 className="h-3.5 w-3.5" />
              Projects
            </CardDescription>
            <CardTitle className="text-2xl font-mono">{projects.length}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5 text-xs">
              <Cpu className="h-3.5 w-3.5" />
              Online org runners
            </CardDescription>
            <CardTitle className="text-2xl font-mono">
              {onlineRunners} / {runners.length}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5 text-xs">
              <GitBranch className="h-3.5 w-3.5" />
              GitHub installations
            </CardDescription>
            <CardTitle className="text-2xl font-mono">
              {installations.length}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      {showCreate ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Connect a repository</CardTitle>
            <CardDescription>
              Select a linked GitHub App installation and repository (`owner/repo`).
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
                <Label htmlFor="project-name">Project name</Label>
                <Input
                  id="project-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="api-service"
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="project-repo">Repository</Label>
                <Input
                  id="project-repo"
                  value={repository}
                  onChange={(event) => setRepository(event.target.value)}
                  placeholder="acme/api-service"
                  className="font-mono"
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="project-install">GitHub installation</Label>
                <select
                  id="project-install"
                  value={installationId}
                  onChange={(event) => setInstallationId(event.target.value)}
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

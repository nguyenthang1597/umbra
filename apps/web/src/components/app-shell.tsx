import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import {
  Building2,
  Cpu,
  FolderGit2,
  LogOut,
  Plus,
  TerminalSquare,
  Users,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';

import {
  authClient,
  type SessionData,
  unwrapAuthResult,
} from '#/lib/auth-client';

import ThemeToggle from './theme-toggle';
import { Button } from './ui/button';
import { Input } from './ui/input';

interface AppShellProps {
  children: ReactNode;
  session: SessionData;
}

export function AppShell({ children, session }: AppShellProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });

  const [creatingOrg, setCreatingOrg] = useState(false);
  const [orgName, setOrgName] = useState('');
  const [orgSlug, setOrgSlug] = useState('');
  const [orgError, setOrgError] = useState<string | null>(null);

  const orgsQuery = useQuery({
    queryFn: async () => unwrapAuthResult(await authClient.organization.list()),
    queryKey: ['organizations'],
  });

  const activeOrgId = session.session.activeOrganizationId ?? '';

  const switchOrgMutation = useMutation({
    mutationFn: async (organizationId: string) =>
      unwrapAuthResult(
        await authClient.organization.setActive({ organizationId }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries();
    },
  });

  const createOrgMutation = useMutation({
    mutationFn: async (input: { name: string; slug: string }) => {
      const created = unwrapAuthResult(
        await authClient.organization.create(input),
      );
      if (created?.id) {
        unwrapAuthResult(
          await authClient.organization.setActive({
            organizationId: created.id,
          }),
        );
      }
      return created;
    },
    onError: (error) => {
      setOrgError(
        error instanceof Error ? error.message : 'Could not create organization',
      );
    },
    onSuccess: async () => {
      setCreatingOrg(false);
      setOrgName('');
      setOrgSlug('');
      setOrgError(null);
      await queryClient.invalidateQueries();
    },
  });

  const signOutMutation = useMutation({
    mutationFn: async () => unwrapAuthResult(await authClient.signOut()),
    onSuccess: async () => {
      queryClient.clear();
      await navigate({ to: '/login' });
    },
  });

  const navItems = [
    { icon: FolderGit2, label: 'Projects', to: '/' as const },
    { icon: Cpu, label: 'Runners', to: '/runners' as const },
    { icon: Users, label: 'Members', to: '/members' as const },
  ];

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      <aside className="flex w-64 shrink-0 flex-col border-r border-sidebar-border bg-sidebar">
        <div className="flex h-14 items-center gap-2.5 border-b border-sidebar-border px-4">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <TerminalSquare className="h-4 w-4" />
          </div>
          <span className="text-sm font-semibold tracking-tight">Umbra CI</span>
          {session.user.role === 'admin' ? (
            <span className="ml-auto rounded bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-primary">
              ADMIN
            </span>
          ) : null}
        </div>

        <div className="border-b border-sidebar-border p-3">
          <label
            htmlFor="org-switcher"
            className="mb-1.5 flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-muted-foreground"
          >
            <span className="flex items-center gap-1">
              <Building2 className="h-3 w-3" />
              Organization
            </span>
            <button
              type="button"
              onClick={() => setCreatingOrg((prev) => !prev)}
              className="inline-flex items-center gap-0.5 text-primary hover:underline"
            >
              <Plus className="h-3 w-3" />
              New
            </button>
          </label>

          <select
            id="org-switcher"
            value={activeOrgId}
            onChange={(event) => {
              if (event.target.value) {
                switchOrgMutation.mutate(event.target.value);
              }
            }}
            className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
          >
            <option value="" disabled>
              Select organization...
            </option>
            {(orgsQuery.data ?? []).map((org) => (
              <option key={org.id} value={org.id}>
                {org.name} ({org.slug})
              </option>
            ))}
          </select>

          {creatingOrg ? (
            <form
              className="mt-2 space-y-2 rounded-md border border-border bg-card p-2.5"
              onSubmit={(event) => {
                event.preventDefault();
                setOrgError(null);
                const slug =
                  orgSlug.trim() ||
                  orgName
                    .trim()
                    .toLowerCase()
                    .replaceAll(/[^a-z0-9]+/g, '-')
                    .replaceAll(/^-|-$/g, '');
                createOrgMutation.mutate({ name: orgName.trim(), slug });
              }}
            >
              <Input
                value={orgName}
                onChange={(event) => setOrgName(event.target.value)}
                placeholder="Organization name"
                className="h-7 text-xs"
                required
              />
              <Input
                value={orgSlug}
                onChange={(event) => setOrgSlug(event.target.value)}
                placeholder="slug (optional)"
                className="h-7 font-mono text-xs"
              />
              {orgError ? (
                <p className="text-[11px] text-destructive">{orgError}</p>
              ) : null}
              <div className="flex justify-end gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => setCreatingOrg(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  disabled={createOrgMutation.isPending}
                >
                  Create
                </Button>
              </div>
            </form>
          ) : null}
        </div>

        <nav className="flex-1 space-y-1 p-3">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active =
              item.to === '/'
                ? pathname === '/' ||
                  pathname.startsWith('/projects') ||
                  pathname.startsWith('/pipelines')
                : pathname.startsWith(item.to);
            return (
              <Link
                key={item.to}
                to={item.to}
                className={`flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition ${
                  active
                    ? 'bg-accent text-accent-foreground'
                    : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
                }`}
              >
                <Icon className="h-4 w-4" />
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="border-t border-sidebar-border p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-xs font-medium">{session.user.name}</p>
              <p className="truncate text-[11px] text-muted-foreground">
                {session.user.email}
              </p>
            </div>
            <ThemeToggle />
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full justify-center text-xs"
            onClick={() => signOutMutation.mutate()}
          >
            <LogOut className="mr-1.5 h-3.5 w-3.5" />
            Sign out
          </Button>
        </div>
      </aside>

      <main className="flex-1 overflow-auto">
        <div className="mx-auto max-w-6xl px-6 py-6">{children}</div>
      </main>
    </div>
  );
}

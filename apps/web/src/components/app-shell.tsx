import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import {
  Bell,
  Building2,
  Check,
  Cpu,
  FolderGit2,
  LogOut,
  Mail,
  Plus,
  ScrollText,
  Shield,
  TerminalSquare,
  Users,
  X,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';

import {
  authClient,
  type SessionData,
  unwrapAuthResult,
} from '#/lib/auth-client';
import { isPlatformAdminRole, usePermissions } from '#/lib/permissions';

import ThemeToggle from './theme-toggle';
import { Button } from './ui/button';
import { Input } from './ui/input';

interface AppShellProps {
  children: ReactNode;
  session: SessionData;
}

const ROLE_BADGE_STYLE: Record<string, string> = {
  admin: 'border-blue-500/30 bg-blue-500/10 text-blue-400',
  member: 'border-zinc-500/30 bg-zinc-500/10 text-zinc-400',
  owner: 'border-violet-500/30 bg-violet-500/10 text-violet-400',
};

const getInitials = (name: string): string => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return 'U';
  }
  if (parts.length === 1) {
    return parts[0]!.slice(0, 2).toUpperCase();
  }
  return `${parts[0]![0] ?? ''}${parts.at(-1)![0] ?? ''}`.toUpperCase();
};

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
  const invitationsQuery = useQuery({
    queryFn: async () =>
      unwrapAuthResult(await authClient.organization.listUserInvitations()),
    queryKey: ['user-invitations'],
    refetchInterval: 30_000,
  });
  const { refetch: refetchSession } = authClient.useSession();
  const { can, role: activeOrgRole } = usePermissions();
  const isPlatformAdmin = isPlatformAdminRole(session.user.role);
  const canReadAudit = can({ audit: ['read'] });

  const activeOrgId = session.session.activeOrganizationId ?? '';

  const resetTenantState = async () => {
    await refetchSession();
    queryClient.removeQueries({
      predicate: (query) => query.queryKey[0] !== 'organizations',
    });
    if (
      pathname.startsWith('/projects/') ||
      pathname.startsWith('/pipelines/')
    ) {
      await navigate({ to: '/' });
    }
    await queryClient.invalidateQueries();
  };

  const switchOrgMutation = useMutation({
    mutationFn: async (organizationId: string) =>
      unwrapAuthResult(
        await authClient.organization.setActive({ organizationId }),
      ),
    onSuccess: async () => {
      await resetTenantState();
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
      await resetTenantState();
    },
  });

  const acceptInviteMutation = useMutation({
    mutationFn: async (invitation: { id: string; organizationId: string }) => {
      unwrapAuthResult(
        await authClient.organization.acceptInvitation({
          invitationId: invitation.id,
        }),
      );
      unwrapAuthResult(
        await authClient.organization.setActive({
          organizationId: invitation.organizationId,
        }),
      );
    },
    onSuccess: async () => {
      await resetTenantState();
    },
  });

  const rejectInviteMutation = useMutation({
    mutationFn: async (invitationId: string) =>
      unwrapAuthResult(
        await authClient.organization.rejectInvitation({ invitationId }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['user-invitations'] });
    },
  });

  const signOutMutation = useMutation({
    mutationFn: async () => unwrapAuthResult(await authClient.signOut()),
    onSuccess: async () => {
      queryClient.clear();
      await navigate({ to: '/login' });
    },
  });

  const pendingInvitations = (invitationsQuery.data ?? []).filter(
    (inv) => inv.status === 'pending',
  );

  const navItems: {
    icon: typeof FolderGit2;
    label: string;
    to:
      | '/'
      | '/admin'
      | '/audit'
      | '/members'
      | '/notifications'
      | '/runners';
  }[] = [
    { icon: FolderGit2, label: 'Projects', to: '/' },
    { icon: Cpu, label: 'Runners', to: '/runners' },
    { icon: Bell, label: 'Notifications', to: '/notifications' },
    { icon: Users, label: 'Members', to: '/members' },
    ...(canReadAudit
      ? [{ icon: ScrollText, label: 'Audit Log', to: '/audit' as const }]
      : []),
    ...(isPlatformAdmin
      ? [{ icon: Shield, label: 'Admin', to: '/admin' as const }]
      : []),
  ];

  const roleStyle =
    (activeOrgRole && ROLE_BADGE_STYLE[activeOrgRole]) ||
    ROLE_BADGE_STYLE.member;

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground md:flex-row">
      <aside className="flex w-full shrink-0 flex-col border-b border-sidebar-border bg-sidebar/95 backdrop-blur-xl md:sticky md:top-0 md:h-screen md:w-64 md:border-r md:border-b-0">
        <div className="flex h-14 items-center gap-2.5 border-b border-sidebar-border px-4">
          <Link to="/" className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-primary to-indigo-500 text-primary-foreground shadow-sm shadow-primary/30">
              <TerminalSquare className="h-4 w-4" />
            </div>
            <div className="leading-none">
              <span className="text-sm font-semibold tracking-tight">Umbra</span>
              <span className="ml-1 rounded bg-primary/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-primary">
                CI
              </span>
            </div>
          </Link>
          {isPlatformAdmin ? (
            <span className="ml-auto rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-[10px] font-semibold tracking-wide text-primary">
              ADMIN
            </span>
          ) : null}
        </div>

        <div className="border-b border-sidebar-border p-3.5">
          <div className="mb-2 flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            <label htmlFor="org-switcher" className="flex items-center gap-1.5">
              <Building2 className="h-3 w-3" />
              Organization
            </label>
            <button
              type="button"
              onClick={() => setCreatingOrg((prev) => !prev)}
              className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium normal-case tracking-normal text-primary transition hover:bg-primary/10"
            >
              <Plus className="h-3 w-3" />
              New
            </button>
          </div>

          <select
            id="org-switcher"
            value={activeOrgId}
            onChange={(event) => {
              if (event.target.value) {
                switchOrgMutation.mutate(event.target.value);
              }
            }}
            className="h-9 w-full rounded-lg border border-border bg-background/90 px-2.5 text-xs font-medium text-foreground shadow-xs transition focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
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

          {activeOrgRole ? (
            <div className="mt-2 flex items-center justify-between text-[11px] text-muted-foreground">
              <span>Your role</span>
              <span
                className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium ${roleStyle}`}
              >
                {activeOrgRole}
              </span>
            </div>
          ) : null}

          {creatingOrg ? (
            <form
              className="mt-3 space-y-2 rounded-lg border border-border bg-card p-3 shadow-sm"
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
                className="h-8 text-xs"
                required
              />
              <Input
                value={orgSlug}
                onChange={(event) => setOrgSlug(event.target.value)}
                placeholder="slug (optional)"
                className="h-8 font-mono text-xs"
              />
              {orgError ? (
                <p className="text-[11px] text-destructive">{orgError}</p>
              ) : null}
              <div className="flex justify-end gap-1.5 pt-0.5">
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

        <nav className="flex gap-1 overflow-x-auto p-3 md:flex-1 md:flex-col md:space-y-1">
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
                className={`relative flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition ${
                  active
                    ? 'bg-primary/12 text-foreground shadow-xs ring-1 ring-primary/20'
                    : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                }`}
              >
                {active ? (
                  <span className="hidden h-4 w-0.5 rounded-full bg-primary md:absolute md:left-0 md:block" />
                ) : null}
                <Icon
                  className={`h-4 w-4 ${active ? 'text-primary' : 'text-muted-foreground'}`}
                />
                {item.label}
              </Link>
            );
          })}
        </nav>

        {pendingInvitations.length > 0 ? (
          <div className="border-t border-sidebar-border p-3.5">
            <p className="mb-2 flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-primary">
              <Mail className="h-3 w-3" />
              Invitations ({pendingInvitations.length})
            </p>
            <div className="space-y-2">
              {pendingInvitations.map((inv) => (
                <div
                  key={inv.id}
                  className="rounded-lg border border-primary/25 bg-primary/5 p-2.5 text-xs"
                >
                  <p className="truncate font-medium text-foreground">
                    {inv.organizationName ?? 'Organization invite'}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    Role: <span className="font-mono">{inv.role}</span>
                  </p>
                  <div className="mt-2 flex gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      className="h-6 flex-1 px-2 text-[11px]"
                      disabled={acceptInviteMutation.isPending}
                      onClick={() =>
                        acceptInviteMutation.mutate({
                          id: inv.id,
                          organizationId: inv.organizationId,
                        })
                      }
                    >
                      <Check className="mr-1 h-3 w-3" />
                      Accept
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-6 px-2 text-[11px]"
                      disabled={rejectInviteMutation.isPending}
                      onClick={() => rejectInviteMutation.mutate(inv.id)}
                    >
                      <X className="h-3 w-3" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="border-t border-sidebar-border p-3.5">
          <div className="mb-3 flex items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/15 font-mono text-xs font-semibold text-primary ring-1 ring-primary/25">
              {getInitials(session.user.name)}
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-semibold leading-tight">
                {session.user.name}
              </p>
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
            className="w-full justify-center text-xs text-muted-foreground hover:text-foreground"
            onClick={() => signOutMutation.mutate()}
          >
            <LogOut className="mr-1.5 h-3.5 w-3.5" />
            Sign out
          </Button>
        </div>
      </aside>

      <main className="bg-ambient-glow min-w-0 flex-1 overflow-auto">
        <div
          key={activeOrgId || 'no-org'}
          className="mx-auto max-w-6xl px-4 py-6 sm:px-8 sm:py-8"
        >
          {children}
        </div>
      </main>
    </div>
  );
}

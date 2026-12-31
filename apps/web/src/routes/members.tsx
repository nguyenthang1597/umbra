import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { Mail, Trash2, UserPlus, Users } from 'lucide-react';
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
import { type OrgRole, usePermissions } from '#/lib/permissions';

const MEMBER_ROLE_BADGE: Record<string, string> = {
  admin: 'border-blue-500/30 bg-blue-500/10 text-blue-400',
  member: 'border-zinc-500/30 bg-zinc-500/10 text-zinc-400',
  owner: 'border-violet-500/30 bg-violet-500/10 text-violet-400',
};

const memberInitials = (name: string): string => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return 'U';
  }
  if (parts.length === 1) {
    return parts[0]!.slice(0, 2).toUpperCase();
  }
  return `${parts[0]![0] ?? ''}${parts.at(-1)![0] ?? ''}`.toUpperCase();
};

export const Route = createFileRoute('/members')({
  component: MembersPage,
});

function MembersPage() {
  const queryClient = useQueryClient();
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<OrgRole>('member');
  const [error, setError] = useState<string | null>(null);

  const { activeOrgId, can, isOwner, session } = usePermissions();
  const canInvite = can({ invitation: ['create'] });
  const canCancelInvite = can({ invitation: ['cancel'] });
  const canUpdateMemberRole = can({ member: ['update'] });
  const canRemoveMember = can({ member: ['delete'] });

  const orgQuery = useQuery({
    enabled: Boolean(activeOrgId),
    queryFn: async () =>
      unwrapAuthResult(
        await authClient.organization.getFullOrganization({
          query: activeOrgId ? { organizationId: activeOrgId } : undefined,
        }),
      ),
    queryKey: ['full-organization', activeOrgId],
  });

  const inviteMutation = useMutation({
    mutationFn: async () =>
      unwrapAuthResult(
        await authClient.organization.inviteMember({
          email: inviteEmail.trim(),
          role: inviteRole,
        }),
      ),
    onError: (err) => {
      setError(err instanceof Error ? err.message : 'Could not invite member');
    },
    onSuccess: async () => {
      setInviteEmail('');
      setError(null);
      await queryClient.invalidateQueries({
        queryKey: ['full-organization', activeOrgId],
      });
    },
  });

  const updateRoleMutation = useMutation({
    mutationFn: async (input: { memberId: string; role: OrgRole }) =>
      unwrapAuthResult(await authClient.organization.updateMemberRole(input)),
    onError: (err) => {
      setError(err instanceof Error ? err.message : 'Could not update role');
    },
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({
        queryKey: ['full-organization', activeOrgId],
      });
    },
  });

  const removeMemberMutation = useMutation({
    mutationFn: async (memberId: string) =>
      unwrapAuthResult(
        await authClient.organization.removeMember({
          memberIdOrEmail: memberId,
        }),
      ),
    onError: (err) => {
      setError(err instanceof Error ? err.message : 'Could not remove member');
    },
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({
        queryKey: ['full-organization', activeOrgId],
      });
    },
  });

  const cancelInviteMutation = useMutation({
    mutationFn: async (invitationId: string) =>
      unwrapAuthResult(
        await authClient.organization.cancelInvitation({ invitationId }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ['full-organization', activeOrgId],
      });
    },
  });

  if (!activeOrgId) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>No active organization</CardTitle>
          <CardDescription>
            Select or create an organization in the sidebar to manage members
            and roles.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const org = orgQuery.data;
  const members = org?.members ?? [];
  const invitations = (org?.invitations ?? []).filter(
    (inv) => inv.status === 'pending',
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Members</h1>
        <p className="text-sm text-muted-foreground">
          Manage organization access and RBAC roles (`owner`, `admin`, `member`)
          for {org?.name ?? 'your organization'}.
        </p>
      </div>

      {canInvite ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <UserPlus className="h-4 w-4" />
              Invite member
            </CardTitle>
            <CardDescription>
              Members can read projects/secrets metadata and trigger or cancel
              pipelines; admins can also create projects, rotate secrets, and
              register runners; owners can delete projects and secrets.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                setError(null);
                inviteMutation.mutate();
              }}
            >
              <div className="min-w-[240px] flex-1 space-y-1.5">
                <Label htmlFor="invite-email">Email address</Label>
                <Input
                  id="invite-email"
                  type="email"
                  value={inviteEmail}
                  onChange={(event) => setInviteEmail(event.target.value)}
                  placeholder="teammate@example.com"
                  required
                />
              </div>
              <div className="w-36 space-y-1.5">
                <Label htmlFor="invite-role">Role</Label>
                <select
                  id="invite-role"
                  value={!isOwner && inviteRole === 'owner' ? 'admin' : inviteRole}
                  onChange={(event) =>
                    setInviteRole(event.target.value as OrgRole)
                  }
                  className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm"
                >
                  <option value="member">member</option>
                  <option value="admin">admin</option>
                  {isOwner ? <option value="owner">owner</option> : null}
                </select>
              </div>
              <Button type="submit" disabled={inviteMutation.isPending}>
                Send invite
              </Button>
            </form>
            {error ? (
              <p className="mt-2 text-xs text-destructive">{error}</p>
            ) : null}
          </CardContent>
        </Card>
      ) : (
        <p className="rounded-lg border border-border bg-muted/30 px-4 py-2.5 text-xs text-muted-foreground">
          You have read-only access to organization membership. Admins and
          owners can invite members and manage roles.
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Users className="h-4 w-4" />
            Active members ({members.length})
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <div className="divide-y divide-border">
            {members.map((member) => {
              const isSelf = member.userId === session?.user.id;
              const targetIsOwner = member.role === 'owner';
              const canEditTarget =
                canUpdateMemberRole && !isSelf && (isOwner || !targetIsOwner);
              const canDeleteTarget =
                canRemoveMember && !isSelf && (isOwner || !targetIsOwner);

              return (
                <div
                  key={member.id}
                  className="flex flex-wrap items-center justify-between gap-4 px-6 py-3.5 transition hover:bg-accent/25"
                >
                  <div className="flex items-center gap-3">
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/12 font-mono text-xs font-semibold text-primary ring-1 ring-primary/20">
                      {memberInitials(member.user.name)}
                    </div>
                    <div>
                      <p className="text-sm font-medium">{member.user.name}</p>
                      <p className="text-xs text-muted-foreground">
                        {member.user.email}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {canEditTarget ? (
                      <select
                        aria-label={`Role for ${member.user.email}`}
                        value={member.role}
                        onChange={(event) =>
                          updateRoleMutation.mutate({
                            memberId: member.id,
                            role: event.target.value as OrgRole,
                          })
                        }
                        className="h-8 rounded-md border border-border bg-background px-2.5 text-xs font-medium"
                      >
                        <option value="member">member</option>
                        <option value="admin">admin</option>
                        {isOwner ? <option value="owner">owner</option> : null}
                      </select>
                    ) : (
                      <span
                        className={`rounded-full border px-2.5 py-0.5 font-mono text-xs font-medium ${
                          MEMBER_ROLE_BADGE[member.role] ??
                          MEMBER_ROLE_BADGE.member
                        }`}
                      >
                        {member.role}
                      </span>
                    )}
                    {canDeleteTarget ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => removeMemberMutation.mutate(member.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-destructive" />
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>

      {invitations.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Mail className="h-4 w-4" />
              Pending invitations ({invitations.length})
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <div className="divide-y divide-border">
              {invitations.map((invitation) => (
                <div
                  key={invitation.id}
                  className="flex items-center justify-between gap-4 px-6 py-3"
                >
                  <div>
                    <p className="text-sm font-medium">{invitation.email}</p>
                    <p className="text-xs text-muted-foreground">
                      Role: <span className="font-mono">{invitation.role}</span>{' '}
                      · Expires{' '}
                      {new Date(invitation.expiresAt).toLocaleDateString()}
                    </p>
                  </div>
                  {canCancelInvite ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => cancelInviteMutation.mutate(invitation.id)}
                    >
                      Cancel
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

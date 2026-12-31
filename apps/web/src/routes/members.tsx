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

export const Route = createFileRoute('/members')({
  component: MembersPage,
});

type OrgRole = 'owner' | 'admin' | 'member';

function MembersPage() {
  const queryClient = useQueryClient();
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<OrgRole>('member');
  const [error, setError] = useState<string | null>(null);

  const { data: session } = authClient.useSession();
  const activeOrgId = session?.session.activeOrganizationId;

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
                value={inviteRole}
                onChange={(event) =>
                  setInviteRole(event.target.value as OrgRole)
                }
                className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm"
              >
                <option value="member">member</option>
                <option value="admin">admin</option>
                <option value="owner">owner</option>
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

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Users className="h-4 w-4" />
            Active members ({members.length})
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <div className="divide-y divide-border">
            {members.map((member) => (
              <div
                key={member.id}
                className="flex flex-wrap items-center justify-between gap-4 px-6 py-3.5"
              >
                <div>
                  <p className="text-sm font-medium">{member.user.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {member.user.email}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <select
                    aria-label={`Role for ${member.user.email}`}
                    value={member.role}
                    onChange={(event) =>
                      updateRoleMutation.mutate({
                        memberId: member.id,
                        role: event.target.value as OrgRole,
                      })
                    }
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs"
                  >
                    <option value="member">member</option>
                    <option value="admin">admin</option>
                    <option value="owner">owner</option>
                  </select>
                  {member.userId === session?.user.id ? null : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => removeMemberMutation.mutate(member.id)}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-destructive" />
                    </Button>
                  )}
                </div>
              </div>
            ))}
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
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => cancelInviteMutation.mutate(invitation.id)}
                  >
                    Cancel
                  </Button>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

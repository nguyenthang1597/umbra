import { roles, type statements } from '@libs/auth/permissions';
import { useQuery } from '@tanstack/react-query';

import { authClient, unwrapAuthResult } from './auth-client';

export type OrgRole = keyof typeof roles;

export type PermissionCheck = {
  [Resource in keyof typeof statements]?: (typeof statements)[Resource][number][];
};

const VALID_ROLES = new Set<string>(Object.keys(roles));

export const parseOrgRoles = (role: string | null | undefined): OrgRole[] => {
  if (!role) {
    return [];
  }
  return role
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry): entry is OrgRole => VALID_ROLES.has(entry));
};

export const hasOrgPermission = (
  role: string | null | undefined,
  permissions: PermissionCheck,
): boolean =>
  parseOrgRoles(role).some((parsedRole) =>
    authClient.organization.checkRolePermission({
      permissions,
      role: parsedRole,
    }),
  );

export const isPlatformAdminRole = (role: string | null | undefined): boolean =>
  Boolean(role?.split(',').some((entry) => entry.trim() === 'admin'));

export const usePermissions = () => {
  const { data: session } = authClient.useSession();
  const activeOrgId = session?.session.activeOrganizationId ?? null;

  const roleQuery = useQuery({
    enabled: Boolean(activeOrgId),
    queryFn: async () =>
      unwrapAuthResult(await authClient.organization.getActiveMemberRole()),
    queryKey: ['active-member-role', activeOrgId],
  });

  const role = activeOrgId ? (roleQuery.data?.role ?? null) : null;
  const parsedRoles = parseOrgRoles(role);

  return {
    activeOrgId,
    can: (permissions: PermissionCheck) => hasOrgPermission(role, permissions),
    isLoading: Boolean(activeOrgId) && roleQuery.isLoading,
    isOwner: parsedRoles.includes('owner'),
    isPlatformAdmin: isPlatformAdminRole(session?.user.role),
    role,
    session,
  };
};

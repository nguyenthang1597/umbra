import { ac, roles } from '@libs/auth/permissions';
import { adminClient, organizationClient } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/react';

import { ApiError, resolveApiOrigin } from './api';

const resolveAuthBaseUrl = (): string => {
  const configured = resolveApiOrigin();
  if (configured) {
    return configured;
  }
  if (globalThis.window !== undefined) {
    return globalThis.window.location.origin;
  }
  return 'http://localhost:3000';
};

export const authClient = createAuthClient({
  basePath: '/v1/auth',
  baseURL: resolveAuthBaseUrl(),
  fetchOptions: {
    credentials: 'include',
  },
  plugins: [adminClient(), organizationClient({ ac, roles })],
});

export type SessionData = typeof authClient.$Infer.Session;

interface BetterAuthError {
  message?: string | null;
  status?: number;
  statusText?: string;
}

export const unwrapAuthResult = <T>(result: {
  data: T;
  error: BetterAuthError | null;
}): T => {
  if (result.error) {
    throw new ApiError(
      result.error.status ?? 400,
      result.error.message || result.error.statusText || 'Authentication error',
    );
  }
  return result.data;
};

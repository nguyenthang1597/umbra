export type PipelineStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELED';

export type JobStatus =
  | 'PENDING'
  | 'QUEUED'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELED'
  | 'TIMED_OUT'
  | 'SKIPPED';

export type TrustLevel = 'trusted' | 'untrusted';
export type RunnerStatus = 'ONLINE' | 'OFFLINE' | 'DRAINING';

export interface GitHubInstallation {
  accountLogin: string;
  configureUrl?: string;
  createdAt?: string;
  id: string;
  installationId: number;
  suspendedAt: string | null;
}

export interface InstallationRepository {
  archived: boolean;
  defaultBranch: string;
  fullName: string;
  id: number;
  isPrivate: boolean;
  name: string;
}

export interface ProjectSummary {
  createdAt: string;
  defaultBranch: string;
  id: string;
  name: string;
  repoUrl: string;
  updatedAt: string;
}

export interface SecretMetadata {
  createdAt: string;
  key: string;
  updatedAt: string;
}

export interface PipelineSummary {
  commitSha: string;
  createdAt: string;
  error: string | null;
  finishedAt: string | null;
  id: string;
  projectId: string;
  ref: string;
  status: PipelineStatus;
  triggerType: 'manual' | 'push' | 'pull_request';
  trust: TrustLevel;
  concurrencyGroup?: string | null;
}

export interface PipelineJob {
  attempt: number;
  finishedAt: string | null;
  id: string;
  name: string;
  queuedAt: string | null;
  requiredTags: string[];
  startedAt: string | null;
  status: JobStatus;
}

export interface PipelineDependency {
  dependsOnJobId: string;
  jobId: string;
}

export interface PipelineDetail extends PipelineSummary {
  dependencies: PipelineDependency[];
  jobs: PipelineJob[];
}

export interface JobArtifact {
  attempt: number;
  createdAt: string;
  id: string;
  name: string;
  sizeBytes: number;
}

export interface JobAttemptSummary {
  attempt: number;
  exitCode: number | null;
  failureReason: string | null;
  finishedAt: string | null;
  hasArchivedLogs: boolean;
  runnerId: string | null;
  runnerName: string | null;
  startedAt: string;
}

export interface RunnerSummary {
  createdAt: string;
  id: string;
  isOneShot: boolean;
  isolationTier: 'dind-vm' | 'dind-sysbox' | 'dind-rootless';
  labels: string[];
  lastHeartbeatAt: string | null;
  name: string;
  organizationId: string | null;
  provider: 'local' | 'ec2' | 'vps';
  revokedAt: string | null;
  scope: 'organization' | 'global';
  status: RunnerStatus;
  updatedAt: string;
}

export interface IssuedRegistrationToken {
  expiresAt: string;
  id?: string;
  token: string;
}

export interface OrganizationLimits {
  allowGlobalFleet: boolean;
  maxArtifactBytes: number;
  maxCacheBytes: number;
  maxConcurrentJobs: number;
  maxJobTimeoutSeconds: number;
  maxLogBytes: number;
}

export interface AdminOrganizationSummary {
  activeJobs: number;
  createdAt: string;
  id: string;
  limits: OrganizationLimits;
  name: string;
  onlineRunners: number;
  projectCount: number;
  slug: string;
}

export interface PipelineListFilters {
  before?: string;
  branch?: string;
  limit?: number;
  status?: PipelineStatus;
  triggerType?: 'manual' | 'push' | 'pull_request';
}

export interface WorkspaceCacheSummary {
  cacheKey: string;
  createdAt: string;
  id: string;
  lastAccessedAt: string;
  scope: string;
  sizeBytes: number;
}

export interface AuditLogEntry {
  action: string;
  actorEmail: string | null;
  actorName: string | null;
  actorUserId: string | null;
  createdAt: string;
  id: string;
  ipAddress: string | null;
  metadata: Record<string, unknown>;
  resourceId: string | null;
  resourceType: string;
}

export type NotificationChannelKind = 'webhook' | 'slack' | 'discord';
export type NotificationEvent =
  | 'pipeline.failed'
  | 'pipeline.recovered'
  | 'pipeline.succeeded'
  | 'pipeline.canceled';

export interface NotificationChannel {
  createdAt: string;
  enabled: boolean;
  events: NotificationEvent[];
  hasSecret: boolean;
  id: string;
  kind: NotificationChannelKind;
  name: string;
  projectId: string | null;
  updatedAt: string;
  url: string;
}

export interface NotificationDelivery {
  attempts: number;
  createdAt: string;
  deliveredAt: string | null;
  event: string;
  id: string;
  lastError: string | null;
  lastStatusCode: number | null;
  pipelineId: string | null;
  status: 'PENDING' | 'DELIVERED' | 'FAILED';
}

export class ApiError extends Error {
  public readonly status: number;

  public constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

const extractErrorMessage = (parsed: unknown, status: number): string => {
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.message === 'string' && obj.message) {
      return obj.message;
    }
    if (typeof obj.error === 'string' && obj.error) {
      return obj.error;
    }
  }
  if (typeof parsed === 'string' && parsed) {
    return parsed;
  }
  return `Request failed with status ${status}`;
};

const DEFAULT_DEV_API_PORT = 3000;
const DEFAULT_DEV_GATEWAY_PORT = 3001;

const normalizeOrigin = (value: string | undefined): string => {
  if (!value) {
    return '';
  }
  return value.trim().replace(/\/+$/, '');
};

export interface ResolveApiOriginOptions {
  configuredOrigin?: string;
  isDev?: boolean;
  location?: {
    hostname: string;
    protocol: string;
  };
}

export const resolveApiOrigin = (
  options: ResolveApiOriginOptions = {},
): string => {
  const envConfigured =
    options.configuredOrigin ??
    import.meta.env.VITE_API_ORIGIN ??
    import.meta.env.VITE_API_URL;
  const configured = normalizeOrigin(envConfigured);
  if (configured) {
    return configured;
  }

  const isDev = options.isDev ?? Boolean(import.meta.env.DEV);
  if (!isDev) {
    return '';
  }

  const loc =
    options.location ??
    (globalThis.window === undefined ? undefined : globalThis.window.location);
  if (loc?.hostname) {
    const protocol = loc.protocol === 'https:' ? 'https:' : 'http:';
    return `${protocol}//${loc.hostname}:${DEFAULT_DEV_API_PORT}`;
  }
  return `http://localhost:${DEFAULT_DEV_API_PORT}`;
};

export const apiUrl = (
  path: string,
  options?: ResolveApiOriginOptions,
): string => {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const origin = resolveApiOrigin(options);
  return origin ? `${origin}${normalizedPath}` : normalizedPath;
};

export interface ResolveGatewayUrlOptions {
  configuredGatewayUrl?: string;
  isDev?: boolean;
  location?: {
    hostname: string;
    origin?: string;
    protocol: string;
  };
}

export const resolveGatewayUrl = (
  options: ResolveGatewayUrlOptions = {},
): string => {
  const configured = normalizeOrigin(
    options.configuredGatewayUrl ?? import.meta.env.VITE_GATEWAY_URL,
  );
  if (configured) {
    return configured;
  }

  const isDev = options.isDev ?? Boolean(import.meta.env.DEV);
  const loc =
    options.location ??
    (globalThis.window === undefined ? undefined : globalThis.window.location);

  if (isDev) {
    if (loc?.hostname) {
      const protocol = loc.protocol === 'https:' ? 'https:' : 'http:';
      return `${protocol}//${loc.hostname}:${DEFAULT_DEV_GATEWAY_PORT}`;
    }
    return `http://localhost:${DEFAULT_DEV_GATEWAY_PORT}`;
  }

  return loc?.origin ?? 'https://gateway.example.com';
};

const request = async <T>(
  path: string,
  init: RequestInit = {},
): Promise<T> => {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  const response = await fetch(apiUrl(path), {
    ...init,
    credentials: 'include',
    headers,
  });
  if (response.status === 204 || response.status === 202) {
    return undefined as T;
  }
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!response.ok) {
    throw new ApiError(
      response.status,
      extractErrorMessage(parsed, response.status),
    );
  }
  return parsed as T;
};

export const api = {
  // GitHub installations
  listInstallations: () =>
    request<GitHubInstallation[]>('/v1/github/installations'),
  listInstallationRepositories: (installationId: string) =>
    request<InstallationRepository[]>(
      `/v1/github/installations/${installationId}/repositories`,
    ),
  getGitHubInstallUrl: () =>
    request<{ connectUrl: string; url: string }>('/v1/github/install-url'),

  // Projects
  listProjects: () => request<ProjectSummary[]>('/v1/projects'),
  getProject: (projectId: string) =>
    request<ProjectSummary>(`/v1/projects/${projectId}`),
  createProject: (input: {
    installationId: string;
    name: string;
    repository: string;
  }) =>
    request<ProjectSummary>('/v1/projects', {
      body: JSON.stringify(input),
      method: 'POST',
    }),
  updateProject: (
    projectId: string,
    input: { defaultBranch?: string; name?: string },
  ) =>
    request<ProjectSummary>(`/v1/projects/${projectId}`, {
      body: JSON.stringify(input),
      method: 'PATCH',
    }),
  deleteProject: (projectId: string) =>
    request<undefined>(`/v1/projects/${projectId}`, { method: 'DELETE' }),

  // Secrets
  listSecrets: (projectId: string) =>
    request<SecretMetadata[]>(`/v1/projects/${projectId}/secrets`),
  createSecret: (projectId: string, input: { key: string; value: string }) =>
    request<SecretMetadata>(`/v1/projects/${projectId}/secrets`, {
      body: JSON.stringify(input),
      method: 'POST',
    }),
  rotateSecret: (projectId: string, key: string, value: string) =>
    request<SecretMetadata>(
      `/v1/projects/${projectId}/secrets/${encodeURIComponent(key)}`,
      {
        body: JSON.stringify({ value }),
        method: 'PUT',
      },
    ),
  deleteSecret: (projectId: string, key: string) =>
    request<undefined>(
      `/v1/projects/${projectId}/secrets/${encodeURIComponent(key)}`,
      { method: 'DELETE' },
    ),

  // Pipelines & jobs
  listPipelines: (projectId: string, filters: PipelineListFilters = {}) => {
    const params = new URLSearchParams();
    if (filters.status) {
      params.set('status', filters.status);
    }
    if (filters.triggerType) {
      params.set('triggerType', filters.triggerType);
    }
    if (filters.branch?.trim()) {
      params.set('branch', filters.branch.trim());
    }
    if (filters.limit) {
      params.set('limit', String(filters.limit));
    }
    if (filters.before) {
      params.set('before', filters.before);
    }
    const qs = params.toString();
    return request<PipelineSummary[]>(
      qs
        ? `/v1/projects/${projectId}/pipelines?${qs}`
        : `/v1/projects/${projectId}/pipelines`,
    );
  },
  triggerPipeline: (projectId: string, ref?: string) =>
    request<{ error?: string; id: string }>(
      `/v1/projects/${projectId}/pipelines`,
      {
        body: JSON.stringify(ref ? { ref } : {}),
        method: 'POST',
      },
    ),
  getPipeline: (pipelineId: string) =>
    request<PipelineDetail>(`/v1/pipelines/${pipelineId}`),
  cancelPipeline: (pipelineId: string) =>
    request<undefined>(`/v1/pipelines/${pipelineId}/cancel`, {
      method: 'POST',
    }),
  rerunPipeline: (pipelineId: string, failedOnly = false) =>
    request<{ pipelineId: string; queued: string[]; resetJobIds: string[] }>(
      `/v1/pipelines/${pipelineId}/rerun`,
      {
        body: JSON.stringify(failedOnly ? { failedOnly: true } : {}),
        method: 'POST',
      },
    ),
  rerunJob: (jobId: string) =>
    request<{ jobId: string; pipelineId: string; resetJobIds: string[] }>(
      `/v1/jobs/${jobId}/rerun`,
      { method: 'POST' },
    ),
  listJobArtifacts: (jobId: string) =>
    request<JobArtifact[]>(`/v1/jobs/${jobId}/artifacts`),
  listJobAttempts: (jobId: string) =>
    request<JobAttemptSummary[]>(`/v1/jobs/${jobId}/attempts`),
  listProjectCaches: (projectId: string) =>
    request<WorkspaceCacheSummary[]>(`/v1/projects/${projectId}/caches`),
  deleteProjectCache: (projectId: string, cacheId: string) =>
    request<undefined>(`/v1/projects/${projectId}/caches/${cacheId}`, {
      method: 'DELETE',
    }),
  getArtifactDownload: (artifactId: string) =>
    request<{
      downloadUrl: string;
      expiresAt: string;
      id: string;
      name: string;
      sizeBytes: number;
    }>(`/v1/artifacts/${artifactId}/download`),
  logStreamUrl: (jobId: string, attempt?: number) =>
    apiUrl(
      attempt && attempt > 0
        ? `/v1/jobs/${jobId}/logs/stream?attempt=${attempt}`
        : `/v1/jobs/${jobId}/logs/stream`,
    ),

  // Runners & global fleet
  listRunners: () => request<RunnerSummary[]>('/v1/runners'),
  createRegistrationToken: () =>
    request<IssuedRegistrationToken>('/v1/runners/registration-tokens', {
      body: '{}',
      method: 'POST',
    }),
  revokeRunner: (runnerId: string) =>
    request<RunnerSummary>(`/v1/runners/${runnerId}/revoke`, {
      body: '{}',
      method: 'POST',
    }),
  listGlobalRunners: () => request<RunnerSummary[]>('/v1/admin/fleet/runners'),
  createGlobalRegistrationToken: () =>
    request<IssuedRegistrationToken>('/v1/admin/fleet/registration-tokens', {
      body: '{}',
      method: 'POST',
    }),
  revokeGlobalRunner: (runnerId: string) =>
    request<RunnerSummary>(`/v1/admin/fleet/runners/${runnerId}/revoke`, {
      body: '{}',
      method: 'POST',
    }),
  listAdminOrganizations: () =>
    request<AdminOrganizationSummary[]>('/v1/admin/organizations'),
  updateOrganizationLimits: (
    organizationId: string,
    patch: Partial<OrganizationLimits>,
  ) =>
    request<OrganizationLimits>(
      `/v1/admin/organizations/${encodeURIComponent(organizationId)}/limits`,
      {
        body: JSON.stringify(patch),
        method: 'PATCH',
      },
    ),

  // Audit logs
  listAuditLogs: (
    filters: {
      action?: string;
      before?: string;
      limit?: number;
      resourceType?: string;
    } = {},
  ) => {
    const params = new URLSearchParams();
    if (filters.action) {
      params.set('action', filters.action);
    }
    if (filters.resourceType) {
      params.set('resourceType', filters.resourceType);
    }
    if (filters.before) {
      params.set('before', filters.before);
    }
    if (filters.limit) {
      params.set('limit', String(filters.limit));
    }
    const qs = params.toString();
    return request<AuditLogEntry[]>(
      qs ? `/v1/audit-logs?${qs}` : '/v1/audit-logs',
    );
  },

  // Notifications
  listNotificationChannels: () =>
    request<NotificationChannel[]>('/v1/notifications/channels'),
  createNotificationChannel: (input: {
    events: NotificationEvent[];
    kind: NotificationChannelKind;
    name: string;
    projectId?: string | null;
    secret?: string;
    url: string;
  }) =>
    request<NotificationChannel>('/v1/notifications/channels', {
      body: JSON.stringify(input),
      method: 'POST',
    }),
  updateNotificationChannel: (
    channelId: string,
    patch: {
      enabled?: boolean;
      events?: NotificationEvent[];
      name?: string;
      secret?: string | null;
      url?: string;
    },
  ) =>
    request<NotificationChannel>(`/v1/notifications/channels/${channelId}`, {
      body: JSON.stringify(patch),
      method: 'PATCH',
    }),
  deleteNotificationChannel: (channelId: string) =>
    request<undefined>(`/v1/notifications/channels/${channelId}`, {
      method: 'DELETE',
    }),
  testNotificationChannel: (channelId: string) =>
    request<{ deliveryId: string }>(
      `/v1/notifications/channels/${channelId}/test`,
      { method: 'POST' },
    ),
  listNotificationDeliveries: (channelId: string) =>
    request<NotificationDelivery[]>(
      `/v1/notifications/channels/${channelId}/deliveries`,
    ),
};

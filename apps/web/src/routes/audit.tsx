import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { ScrollText } from 'lucide-react';
import { useState } from 'react';

import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';
import { api, type AuditLogEntry } from '#/lib/api';
import { usePermissions } from '#/lib/permissions';

export const Route = createFileRoute('/audit')({
  component: AuditLogPage,
});

const PAGE_SIZE = 50;

const RESOURCE_TYPES = [
  'project',
  'secret',
  'runner',
  'pipeline',
  'job',
  'cache',
  'notification',
  'organization',
] as const;

function AuditRow({ entry }: { entry: AuditLogEntry }) {
  const metadataPairs = Object.entries(entry.metadata);
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 px-5 py-3.5 text-xs">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-md border border-primary/25 bg-primary/10 px-2 py-0.5 font-mono text-[11px] font-medium text-primary">
            {entry.action}
          </span>
          <span className="rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
            {entry.resourceType}
            {entry.resourceId ? `:${entry.resourceId.slice(0, 16)}` : ''}
          </span>
          {entry.ipAddress ? (
            <span className="font-mono text-[11px] text-muted-foreground">
              {entry.ipAddress}
            </span>
          ) : null}
        </div>
        {metadataPairs.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {metadataPairs.map(([key, value]) => (
              <span
                key={key}
                className="rounded bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
              >
                {key}={JSON.stringify(value)}
              </span>
            ))}
          </div>
        ) : null}
      </div>
      <div className="shrink-0 text-right text-[11px] text-muted-foreground">
        <p className="font-medium text-foreground/90">
          {entry.actorName ?? entry.actorEmail ?? 'System'}
        </p>
        <p>{new Date(entry.createdAt).toLocaleString()}</p>
      </div>
    </div>
  );
}

function AuditLogPage() {
  const { activeOrgId, can, isLoading } = usePermissions();
  const canRead = can({ audit: ['read'] });

  const [resourceType, setResourceType] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);

  const logsQuery = useQuery({
    enabled: Boolean(activeOrgId) && canRead,
    queryFn: () =>
      api.listAuditLogs({
        action: actionFilter.trim() || undefined,
        limit,
        resourceType: resourceType || undefined,
      }),
    queryKey: ['audit-logs', activeOrgId, resourceType, actionFilter, limit],
  });

  if (isLoading) {
    return (
      <p className="text-sm text-muted-foreground">Checking permissions...</p>
    );
  }

  if (!canRead) {
    return (
      <div className="rounded-xl border border-border/80 bg-card p-8 text-center">
        <ScrollText className="mx-auto mb-2 h-8 w-8 text-muted-foreground" />
        <h1 className="text-base font-semibold">Audit log access restricted</h1>
        <p className="mt-1 text-xs text-muted-foreground">
          Only organization owners and admins can inspect the audit trail.
        </p>
      </div>
    );
  }

  const entries = logsQuery.data ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Audit Log</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Immutable trail of security-sensitive actions across this
          organization.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Filter by resource type"
          value={resourceType}
          onChange={(event) => {
            setResourceType(event.target.value);
            setLimit(PAGE_SIZE);
          }}
          className="h-8 rounded-lg border border-border/80 bg-card px-2.5 text-xs text-foreground"
        >
          <option value="">All resources</option>
          {RESOURCE_TYPES.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
        <Input
          value={actionFilter}
          onChange={(event) => {
            setActionFilter(event.target.value);
            setLimit(PAGE_SIZE);
          }}
          placeholder="Filter by action prefix (e.g. secret.)..."
          className="h-8 w-64 bg-card font-mono text-xs"
          aria-label="Filter by action prefix"
        />
      </div>

      <div className="overflow-hidden rounded-xl border border-border/80 bg-card/90 shadow-xs">
        {entries.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            {logsQuery.isLoading
              ? 'Loading audit log...'
              : 'No audit events match the current filters.'}
          </div>
        ) : (
          <div className="divide-y divide-border/70">
            {entries.map((entry) => (
              <AuditRow key={entry.id} entry={entry} />
            ))}
          </div>
        )}
      </div>

      {entries.length >= limit ? (
        <div className="flex justify-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={logsQuery.isFetching}
            onClick={() => setLimit((n) => n + PAGE_SIZE)}
          >
            {logsQuery.isFetching ? 'Loading...' : 'Load older events'}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

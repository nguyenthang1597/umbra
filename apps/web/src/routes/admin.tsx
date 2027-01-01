import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { Check, Save, Shield } from 'lucide-react';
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
import {
  type AdminOrganizationSummary,
  api,
  type OrganizationLimits,
} from '#/lib/api';
import { usePermissions } from '#/lib/permissions';

export const Route = createFileRoute('/admin')({
  component: AdminConsolePage,
});

const MIB = 1024 * 1024;

function OrgLimitsRow({ org }: { org: AdminOrganizationSummary }) {
  const queryClient = useQueryClient();
  const [allowGlobalFleet, setAllowGlobalFleet] = useState(
    org.limits.allowGlobalFleet,
  );
  const [maxConcurrentJobs, setMaxConcurrentJobs] = useState(
    String(org.limits.maxConcurrentJobs),
  );
  const [maxJobTimeoutMinutes, setMaxJobTimeoutMinutes] = useState(
    String(Math.max(1, Math.round(org.limits.maxJobTimeoutSeconds / 60))),
  );
  const [maxArtifactMiB, setMaxArtifactMiB] = useState(
    String(Math.max(0, Math.round(org.limits.maxArtifactBytes / MIB))),
  );
  const [maxCacheMiB, setMaxCacheMiB] = useState(
    String(Math.max(0, Math.round(org.limits.maxCacheBytes / MIB))),
  );
  const [maxLogMiB, setMaxLogMiB] = useState(
    String(Math.max(0, Math.round(org.limits.maxLogBytes / MIB))),
  );
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const saveMutation = useMutation({
    mutationFn: () => {
      const patch: Partial<OrganizationLimits> = {
        allowGlobalFleet,
        maxArtifactBytes: Math.max(0, Number(maxArtifactMiB)) * MIB,
        maxCacheBytes: Math.max(0, Number(maxCacheMiB)) * MIB,
        maxConcurrentJobs: Math.max(0, Math.trunc(Number(maxConcurrentJobs))),
        maxJobTimeoutSeconds:
          Math.max(1, Math.trunc(Number(maxJobTimeoutMinutes))) * 60,
        maxLogBytes: Math.max(0, Number(maxLogMiB)) * MIB,
      };
      return api.updateOrganizationLimits(org.id, patch);
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : 'Could not update limits');
    },
    onSuccess: async () => {
      setError(null);
      setSaved(true);
      setTimeout(() => setSaved(false), 1800);
      await queryClient.invalidateQueries({ queryKey: ['admin-organizations'] });
    },
  });

  return (
    <Card className="border-border/80 bg-card/90">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">{org.name}</CardTitle>
            <CardDescription className="font-mono text-xs">
              {org.slug} · {org.projectCount} projects · {org.onlineRunners}{' '}
              online runners · {org.activeJobs} active jobs
            </CardDescription>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-border/80 bg-background/70 px-3 py-1.5 text-xs font-medium">
            <input
              type="checkbox"
              checked={allowGlobalFleet}
              onChange={(event) => setAllowGlobalFleet(event.target.checked)}
              className="h-3.5 w-3.5 accent-primary"
            />
            Allow global EC2 fleet
          </label>
        </div>
      </CardHeader>
      <CardContent>
        <form
          className="grid gap-3 sm:grid-cols-6"
          onSubmit={(event) => {
            event.preventDefault();
            saveMutation.mutate();
          }}
        >
          <div className="space-y-1">
            <Label htmlFor={`conc-${org.id}`} className="text-xs">
              Max concurrent jobs
            </Label>
            <Input
              id={`conc-${org.id}`}
              type="number"
              min={0}
              value={maxConcurrentJobs}
              onChange={(event) => setMaxConcurrentJobs(event.target.value)}
              className="h-8 font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`timeout-${org.id}`} className="text-xs">
              Max timeout (min)
            </Label>
            <Input
              id={`timeout-${org.id}`}
              type="number"
              min={1}
              value={maxJobTimeoutMinutes}
              onChange={(event) => setMaxJobTimeoutMinutes(event.target.value)}
              className="h-8 font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`art-${org.id}`} className="text-xs">
              Max artifacts (MiB)
            </Label>
            <Input
              id={`art-${org.id}`}
              type="number"
              min={0}
              value={maxArtifactMiB}
              onChange={(event) => setMaxArtifactMiB(event.target.value)}
              className="h-8 font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`cache-${org.id}`} className="text-xs">
              Max cache (MiB)
            </Label>
            <Input
              id={`cache-${org.id}`}
              type="number"
              min={0}
              value={maxCacheMiB}
              onChange={(event) => setMaxCacheMiB(event.target.value)}
              className="h-8 font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`log-${org.id}`} className="text-xs">
              Max log size (MiB)
            </Label>
            <Input
              id={`log-${org.id}`}
              type="number"
              min={0}
              value={maxLogMiB}
              onChange={(event) => setMaxLogMiB(event.target.value)}
              className="h-8 font-mono text-xs"
            />
          </div>
          <div className="flex items-end justify-end">
            <Button
              type="submit"
              size="sm"
              className="h-8 w-full sm:w-auto"
              disabled={saveMutation.isPending}
            >
              {saved ? (
                <Check className="mr-1.5 h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Save className="mr-1.5 h-3.5 w-3.5" />
              )}
              {saved ? 'Saved' : 'Save limits'}
            </Button>
          </div>
          {error ? (
            <p className="text-xs text-destructive sm:col-span-6">{error}</p>
          ) : null}
        </form>
      </CardContent>
    </Card>
  );
}

function AdminConsolePage() {
  const { isPlatformAdmin } = usePermissions();

  const orgsQuery = useQuery({
    enabled: isPlatformAdmin,
    queryFn: () => api.listAdminOrganizations(),
    queryKey: ['admin-organizations'],
  });

  if (!isPlatformAdmin) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Platform administrator required</CardTitle>
          <CardDescription>
            This console is restricted to platform administrators managing
            organization quotas and global fleet access.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const orgs = orgsQuery.data ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
          <Shield className="h-5 w-5 text-primary" />
          Platform Admin — Organization Limits
        </h1>
        <p className="text-sm text-muted-foreground">
          Configure global EC2 fleet eligibility, concurrency limits, timeouts,
          and artifact/log quotas per tenant.
        </p>
      </div>

      {orgsQuery.isLoading ? (
        <p className="text-sm text-muted-foreground">Loading organizations...</p>
      ) : (
        <div className="space-y-4">
          {orgs.map((org) => (
            <OrgLimitsRow key={org.id} org={org} />
          ))}
        </div>
      )}
    </div>
  );
}

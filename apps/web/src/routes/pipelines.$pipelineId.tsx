import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  ArrowLeft,
  Ban,
  GitBranch,
  GitCommitHorizontal,
} from 'lucide-react';
import { useEffect, useState } from 'react';

import { LiveLogViewer } from '#/components/live-log-viewer';
import { PipelineDag } from '#/components/pipeline-dag';
import {
  LiveDuration,
  shortRef,
  shortSha,
  StatusBadge,
  TrustBadge,
} from '#/components/status-badge';
import { Button } from '#/components/ui/button';
import { api, type PipelineStatus } from '#/lib/api';
import { usePermissions } from '#/lib/permissions';

export const Route = createFileRoute('/pipelines/$pipelineId')({
  component: PipelineDetailPage,
});

const TERMINAL_PIPELINE_STATUSES = new Set<PipelineStatus>([
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
]);

function PipelineDetailPage() {
  const { pipelineId } = Route.useParams();
  const queryClient = useQueryClient();
  const { can } = usePermissions();
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const pipelineQuery = useQuery({
    queryFn: () => api.getPipeline(pipelineId),
    queryKey: ['pipeline', pipelineId],
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (status && TERMINAL_PIPELINE_STATUSES.has(status)) {
        return false;
      }
      return 3000;
    },
  });

  const cancelMutation = useMutation({
    mutationFn: () => api.cancelPipeline(pipelineId),
    onError: (err) => {
      setCancelError(
        err instanceof Error ? err.message : 'Could not cancel pipeline',
      );
    },
    onSuccess: async () => {
      setCancelError(null);
      await queryClient.invalidateQueries({
        queryKey: ['pipeline', pipelineId],
      });
    },
  });

  const pipeline = pipelineQuery.data;

  useEffect(() => {
    if (!pipeline || pipeline.jobs.length === 0) {
      return;
    }
    const stillPresent = pipeline.jobs.some((job) => job.id === selectedJobId);
    if (!stillPresent) {
      const running = pipeline.jobs.find((job) => job.status === 'RUNNING');
      const failed = pipeline.jobs.find((job) => job.status === 'FAILED');
      setSelectedJobId((running ?? failed ?? pipeline.jobs[0])!.id);
    }
  }, [pipeline, selectedJobId]);

  if (pipelineQuery.isLoading) {
    return <p className="text-sm text-muted-foreground">Loading pipeline...</p>;
  }

  if (!pipeline) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-destructive">Pipeline not found.</p>
        <Button asChild variant="outline" size="sm">
          <Link to="/">Back to projects</Link>
        </Button>
      </div>
    );
  }

  const selectedJob =
    pipeline.jobs.find((job) => job.id === selectedJobId) ?? null;
  const canCancel =
    !TERMINAL_PIPELINE_STATUSES.has(pipeline.status) &&
    can({ pipeline: ['cancel'] });
  const succeededJobs = pipeline.jobs.filter(
    (job) => job.status === 'SUCCEEDED',
  ).length;

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-border/80 bg-card/90 p-5 shadow-xs">
        <Link
          to="/projects/$projectId"
          params={{ projectId: pipeline.projectId }}
          className="mb-3 inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to project
        </Link>

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2.5">
              <StatusBadge status={pipeline.status} />
              <TrustBadge trust={pipeline.trust} />
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border/80 bg-muted/50 px-2 py-0.5 font-mono text-xs font-semibold">
                <GitBranch className="h-3.5 w-3.5 text-primary" />
                {shortRef(pipeline.ref)}
              </span>
              <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/70 px-2 py-0.5 font-mono text-xs text-muted-foreground">
                <GitCommitHorizontal className="h-3.5 w-3.5" />
                {shortSha(pipeline.commitSha)}
              </span>
              <span className="rounded-md bg-muted/60 px-2 py-0.5 font-mono text-xs text-muted-foreground tabular-nums">
                {succeededJobs} / {pipeline.jobs.length} jobs passed
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Triggered via{' '}
              <span className="font-medium capitalize text-foreground/90">
                {pipeline.triggerType.replace('_', ' ')}
              </span>{' '}
              · Duration{' '}
              <LiveDuration
                startedAt={pipeline.createdAt}
                finishedAt={pipeline.finishedAt}
                active={!TERMINAL_PIPELINE_STATUSES.has(pipeline.status)}
                className="text-foreground/90"
              />{' '}
              · Started {new Date(pipeline.createdAt).toLocaleString()}
            </p>
          </div>

          {canCancel ? (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={() => cancelMutation.mutate()}
              disabled={cancelMutation.isPending}
            >
              <Ban className="mr-1.5 h-3.5 w-3.5" />
              Cancel pipeline
            </Button>
          ) : null}
        </div>

        {cancelError ? (
          <p className="mt-3 text-xs text-destructive">{cancelError}</p>
        ) : null}
      </div>

      {pipeline.error ? (
        <div className="flex items-start gap-2.5 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-medium">Pipeline file error</p>
            <p className="mt-0.5 font-mono text-xs">{pipeline.error}</p>
          </div>
        </div>
      ) : null}

      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Execution graph (DAG)</h2>
          <span className="text-xs text-muted-foreground">
            Click a job node to stream logs and inspect artifacts
          </span>
        </div>
        <PipelineDag
          jobs={pipeline.jobs}
          dependencies={pipeline.dependencies}
          selectedJobId={selectedJobId}
          onSelectJob={setSelectedJobId}
        />
      </section>

      {selectedJob ? (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold">Live logs &amp; artifacts</h2>
          <LiveLogViewer job={selectedJob} />
        </section>
      ) : null}
    </div>
  );
}

import { useMemo } from 'react';

import type { PipelineDependency, PipelineJob } from '#/lib/api';

import { layoutPipelineDag } from '#/lib/dag-layout';

import { formatDuration, StatusIcon } from './status-badge';

interface PipelineDagProps {
  dependencies: PipelineDependency[];
  jobs: PipelineJob[];
  onSelectJob: (jobId: string) => void;
  selectedJobId: string | null;
}

const NODE_BORDER: Record<PipelineJob['status'], string> = {
  CANCELED: 'border-zinc-500/40',
  FAILED: 'border-red-500/60',
  PENDING: 'border-border',
  QUEUED: 'border-amber-500/50',
  RUNNING: 'border-blue-500/70',
  SKIPPED: 'border-zinc-500/30 opacity-75',
  SUCCEEDED: 'border-emerald-500/60',
  TIMED_OUT: 'border-orange-500/60',
};

export function PipelineDag({
  dependencies,
  jobs,
  onSelectJob,
  selectedJobId,
}: PipelineDagProps) {
  const layout = useMemo(
    () => layoutPipelineDag(jobs, dependencies),
    [jobs, dependencies],
  );

  if (jobs.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
        No jobs were created for this pipeline.
      </div>
    );
  }

  return (
    <div className="overflow-x-auto rounded-lg border border-border bg-card/50">
      <div
        className="relative"
        style={{ height: layout.height, minWidth: layout.width }}
      >
        <svg
          width={layout.width}
          height={layout.height}
          className="pointer-events-none absolute inset-0"
          aria-hidden="true"
        >
          {layout.edges.map((edge) => {
            const highlighted =
              selectedJobId === edge.fromJobId ||
              selectedJobId === edge.toJobId;
            return (
              <path
                key={edge.id}
                d={edge.path}
                fill="none"
                stroke={
                  highlighted
                    ? 'var(--color-primary)'
                    : 'var(--color-border)'
                }
                strokeWidth={highlighted ? 2.25 : 1.5}
              />
            );
          })}
        </svg>

        {layout.nodes.map(({ job, x, y }) => {
          const isSelected = job.id === selectedJobId;
          return (
            <button
              key={job.id}
              type="button"
              onClick={() => onSelectJob(job.id)}
              style={{
                height: layout.nodeHeight,
                left: x,
                top: y,
                width: layout.nodeWidth,
              }}
              className={`absolute flex flex-col justify-between rounded-lg border bg-card px-3.5 py-2.5 text-left transition hover:bg-accent/60 ${
                NODE_BORDER[job.status]
              } ${isSelected ? 'ring-2 ring-primary' : ''}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
                  <StatusIcon status={job.status} className="h-4 w-4 shrink-0" />
                  <span className="truncate">{job.name}</span>
                </span>
                {job.attempt > 1 ? (
                  <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    #{job.attempt}
                  </span>
                ) : null}
              </div>

              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span className="font-mono">
                  {formatDuration(job.startedAt, job.finishedAt)}
                </span>
                {job.requiredTags.length > 0 ? (
                  <span className="max-w-[120px] truncate font-mono text-[11px]">
                    {job.requiredTags.join(', ')}
                  </span>
                ) : (
                  <span className="text-[11px]">default</span>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

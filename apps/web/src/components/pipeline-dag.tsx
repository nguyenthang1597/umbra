import { useMemo } from 'react';

import type { PipelineDependency, PipelineJob } from '#/lib/api';

import { layoutPipelineDag } from '#/lib/dag-layout';

import { LiveDuration, StatusIcon } from './status-badge';

interface PipelineDagProps {
  dependencies: PipelineDependency[];
  jobs: PipelineJob[];
  onSelectJob: (jobId: string) => void;
  selectedJobId: string | null;
}

const NODE_ACCENT: Record<PipelineJob['status'], string> = {
  CANCELED: 'bg-zinc-500',
  FAILED: 'bg-red-500',
  PENDING: 'bg-zinc-600/60',
  QUEUED: 'bg-amber-500',
  RUNNING: 'bg-blue-500',
  SKIPPED: 'bg-zinc-600/40',
  SUCCEEDED: 'bg-emerald-500',
  TIMED_OUT: 'bg-orange-500',
};

const NODE_BORDER: Record<PipelineJob['status'], string> = {
  CANCELED: 'border-zinc-500/35',
  FAILED: 'border-red-500/45 bg-red-500/[0.03]',
  PENDING: 'border-border/80',
  QUEUED: 'border-amber-500/45 bg-amber-500/[0.03]',
  RUNNING: 'border-blue-500/60 bg-blue-500/[0.05] shadow-md shadow-blue-500/10',
  SKIPPED: 'border-zinc-500/25 opacity-65',
  SUCCEEDED: 'border-emerald-500/40 bg-emerald-500/[0.02]',
  TIMED_OUT: 'border-orange-500/45 bg-orange-500/[0.03]',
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

  const statusById = useMemo(
    () => new Map(jobs.map((job) => [job.id, job.status])),
    [jobs],
  );

  if (jobs.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-border bg-card/40 p-10 text-center text-sm text-muted-foreground">
        No jobs were created for this pipeline.
      </div>
    );
  }

  return (
    <div className="bg-dot-grid overflow-x-auto rounded-xl border border-border/80 bg-card/40 shadow-inner">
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
            const targetRunning = statusById.get(edge.toJobId) === 'RUNNING';
            const sourceSucceeded =
              statusById.get(edge.fromJobId) === 'SUCCEEDED';

            let stroke = 'var(--color-border)';
            if (targetRunning) {
              stroke = '#3b82f6';
            } else if (highlighted) {
              stroke = 'var(--color-primary)';
            } else if (sourceSucceeded) {
              stroke = 'oklch(0.65 0.16 155 / 0.55)';
            }

            return (
              <path
                key={edge.id}
                d={edge.path}
                fill="none"
                stroke={stroke}
                strokeWidth={highlighted || targetRunning ? 2.25 : 1.5}
                strokeDasharray={targetRunning ? '6 6' : undefined}
                className={targetRunning ? 'animate-dag-flow' : undefined}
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
              className={`group absolute flex flex-col justify-between overflow-hidden rounded-xl border bg-card/95 py-2.5 pr-3.5 pl-4 text-left backdrop-blur-sm transition duration-150 hover:-translate-y-0.5 hover:shadow-md ${
                NODE_BORDER[job.status]
              } ${isSelected ? 'ring-2 ring-primary shadow-lg shadow-primary/15' : ''}`}
            >
              <span
                className={`absolute inset-y-0 left-0 w-1 ${NODE_ACCENT[job.status]}`}
              />
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
                  <StatusIcon status={job.status} className="h-4 w-4 shrink-0" />
                  <span className="truncate">{job.name}</span>
                </span>
                {job.attempt > 1 ? (
                  <span className="shrink-0 rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    #{job.attempt}
                  </span>
                ) : null}
              </div>

              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <LiveDuration
                  startedAt={job.startedAt}
                  finishedAt={job.finishedAt}
                  active={job.status === 'RUNNING'}
                  className={
                    job.status === 'RUNNING'
                      ? 'font-medium text-blue-400'
                      : undefined
                  }
                />
                {job.requiredTags.length > 0 ? (
                  <span className="max-w-[120px] truncate rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[10px]">
                    {job.requiredTags.join(', ')}
                  </span>
                ) : (
                  <span className="text-[11px] text-muted-foreground/75">
                    default
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

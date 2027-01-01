import { useQuery } from '@tanstack/react-query';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  FileArchive,
  Layers,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Terminal,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { parseAnsi } from '#/lib/ansi';
import {
  api,
  type JobArtifact,
  type JobAttemptSummary,
  type PipelineJob,
} from '#/lib/api';

import { formatBytes, LiveDuration, StatusBadge } from './status-badge';
import { Button } from './ui/button';
import { Input } from './ui/input';

interface LogEntry {
  data: string;
  id: string;
  seq: number;
  step: string;
  ts: number;
}

type StreamState = 'idle' | 'connecting' | 'streaming' | 'done' | 'error';

const TERMINAL_JOB_STATUSES = new Set<PipelineJob['status']>([
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
  'TIMED_OUT',
  'SKIPPED',
]);

const STREAM_STATE_LABELS: Record<StreamState, string> = {
  connecting: 'Connecting...',
  done: 'Log complete',
  error: 'Reconnecting...',
  idle: 'Waiting for execution',
  streaming: 'Live stream',
};

const STREAM_DOT_CLASSES: Record<StreamState, string> = {
  connecting: 'animate-pulse bg-amber-400',
  done: 'bg-zinc-400',
  error: 'bg-red-400',
  idle: 'bg-zinc-500',
  streaming: 'animate-pulse bg-emerald-400',
};

const emptyLogMessage = (status: PipelineJob['status']): string => {
  if (status === 'PENDING') {
    return 'Waiting for parent jobs to complete...';
  }
  if (status === 'QUEUED') {
    return 'Queued — waiting for an eligible runner to claim this job...';
  }
  return 'No log output received yet.';
};

type ParsedSseFrame =
  | { eventId: string; kind: 'done' }
  | { entry: LogEntry; eventId: string; kind: 'log' }
  | { eventId: string; kind: 'ignore' };

const parseSseFrame = (rawBlock: string): ParsedSseFrame => {
  let eventType = 'message';
  let eventId = '';
  const dataLines: string[] = [];

  for (const line of rawBlock.split('\n')) {
    if (!line || line.startsWith(':')) {
      continue;
    }
    if (line.startsWith('event:')) {
      eventType = line.slice(6).trim();
    } else if (line.startsWith('id:')) {
      eventId = line.slice(3).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trim());
    }
  }

  if (eventType === 'done') {
    return { eventId, kind: 'done' };
  }
  if (eventType !== 'log' || dataLines.length === 0) {
    return { eventId, kind: 'ignore' };
  }
  try {
    const payload = JSON.parse(dataLines.join('\n')) as {
      data: string;
      seq: number;
      step: string;
      ts: number;
    };
    return {
      entry: {
        data: payload.data,
        id: eventId || `${payload.seq}`,
        seq: payload.seq,
        step: payload.step || 'default',
        ts: payload.ts,
      },
      eventId,
      kind: 'log',
    };
  } catch {
    return { eventId, kind: 'ignore' };
  }
};

function AnsiLine({ text }: { text: string }) {
  const segments = parseAnsi(text);
  return (
    <>
      {segments.map((segment, index) => (
        <span
          // oxlint-disable-next-line react/no-array-index-key
          key={index}
          className={segment.className || undefined}
        >
          {segment.text}
        </span>
      ))}
    </>
  );
}

const formatAttemptLabel = (
  item: JobAttemptSummary,
  latestAttempt: number,
): string => {
  const parts = [`Attempt #${item.attempt}`];
  if (item.attempt === latestAttempt) {
    parts.push('(latest)');
  } else if (item.exitCode !== null) {
    parts.push(`· exit ${item.exitCode}`);
  } else if (item.failureReason) {
    parts.push(`· ${item.failureReason}`);
  }
  return parts.join(' ');
};

function ArtifactsPanel({
  artifacts,
  downloadError,
  onDownload,
}: {
  artifacts: JobArtifact[];
  downloadError: string | null;
  onDownload: (artifactId: string) => void;
}) {
  return (
    <div className="rounded-xl border border-border/80 bg-card p-5 shadow-sm">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <FileArchive className="h-4 w-4 text-primary" />
          Artifacts
          <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] font-medium text-muted-foreground">
            {artifacts.length}
          </span>
        </h3>
        {downloadError ? (
          <span className="text-xs text-destructive">{downloadError}</span>
        ) : null}
      </div>
      {artifacts.length > 0 ? (
        <div className="divide-y divide-border/80 overflow-hidden rounded-lg border border-border/80">
          {artifacts.map((artifact) => (
            <div
              key={artifact.id}
              className="flex items-center justify-between gap-4 px-3.5 py-2.5 text-sm transition hover:bg-accent/30"
            >
              <div className="min-w-0">
                <p className="truncate font-mono text-xs font-medium text-foreground">
                  {artifact.name}
                </p>
                <p className="text-xs text-muted-foreground">
                  {formatBytes(artifact.sizeBytes)} · attempt #{artifact.attempt}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                onClick={() => onDownload(artifact.id)}
              >
                <Download className="mr-1.5 h-3.5 w-3.5" />
                Download
              </Button>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          No artifacts uploaded for this job.
        </p>
      )}
    </div>
  );
}

interface StepGroup {
  durationMs: number;
  entries: LogEntry[];
  step: string;
}

const groupEntriesByStep = (entries: LogEntry[]): StepGroup[] => {
  const groups: StepGroup[] = [];
  for (const entry of entries) {
    const last = groups.at(-1);
    if (last && last.step === entry.step) {
      last.entries.push(entry);
    } else {
      groups.push({ durationMs: 0, entries: [entry], step: entry.step });
    }
  }
  for (const group of groups) {
    const [first] = group.entries;
    const last = group.entries.at(-1);
    if (first && last && last.ts >= first.ts) {
      group.durationMs = last.ts - first.ts;
    }
  }
  return groups;
};

const formatStepDuration = (durationMs: number): string => {
  if (durationMs < 1000) {
    return '<1s';
  }
  const totalSec = Math.floor(durationMs / 1000);
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
};

function GroupedLogsBody({
  collapsedSteps,
  entries,
  onToggleStep,
}: {
  collapsedSteps: Set<string>;
  entries: LogEntry[];
  onToggleStep: (key: string) => void;
}) {
  const groups = useMemo(() => groupEntriesByStep(entries), [entries]);
  return (
    <div className="space-y-2">
      {groups.map((group, groupIdx) => {
        const key = `${group.step}-${groupIdx}`;
        const collapsed = collapsedSteps.has(key);
        return (
          <div
            key={key}
            className="overflow-hidden rounded-lg border border-zinc-800/80 bg-zinc-950/60"
          >
            <button
              type="button"
              onClick={() => onToggleStep(key)}
              className="flex w-full items-center justify-between gap-2 bg-zinc-900/70 px-3 py-1.5 text-left text-xs text-zinc-200 transition hover:bg-zinc-900"
            >
              <span className="flex items-center gap-1.5 font-mono font-medium text-indigo-300">
                {collapsed ? (
                  <ChevronRight className="h-3.5 w-3.5 text-zinc-400" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 text-zinc-400" />
                )}
                {group.step}
              </span>
              <span className="flex items-center gap-3 font-mono text-[11px] text-zinc-400 tabular-nums">
                <span>{group.entries.length} lines</span>
                <span>{formatStepDuration(group.durationMs)}</span>
              </span>
            </button>
            {collapsed ? null : (
              <div className="p-2">
                {group.entries.map((entry, idx) => (
                  <div
                    key={entry.id}
                    className="flex gap-3 rounded px-1.5 whitespace-pre-wrap break-all hover:bg-white/[0.04]"
                  >
                    <span className="w-8 shrink-0 select-none text-right text-zinc-600 tabular-nums">
                      {idx + 1}
                    </span>
                    <span className="flex-1 text-zinc-100">
                      <AnsiLine text={entry.data} />
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function LogHeaderControls({
  autoScroll,
  canRerun,
  copied,
  grouped,
  hasEntries,
  onCopy,
  onDownload,
  onReload,
  onRerun,
  onToggleAutoScroll,
  onToggleGrouped,
  rerunPending,
  streamState,
}: {
  autoScroll: boolean;
  canRerun: boolean;
  copied: boolean;
  grouped: boolean;
  hasEntries: boolean;
  onCopy: () => void;
  onDownload: () => void;
  onReload: () => void;
  onRerun?: () => void;
  onToggleAutoScroll: () => void;
  onToggleGrouped: () => void;
  rerunPending: boolean;
  streamState: StreamState;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-background/70 px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
        <span
          className={`h-1.5 w-1.5 rounded-full ${STREAM_DOT_CLASSES[streamState]}`}
        />
        {STREAM_STATE_LABELS[streamState]}
      </span>
      {canRerun && onRerun ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 text-xs"
          disabled={rerunPending}
          onClick={onRerun}
        >
          {rerunPending ? (
            <Loader2 className="mr-1 h-3 w-3 animate-spin" />
          ) : (
            <RotateCcw className="mr-1 h-3 w-3" />
          )}
          Rerun
        </Button>
      ) : null}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7 text-xs"
        onClick={onToggleGrouped}
      >
        <Layers className="mr-1 h-3 w-3" />
        {grouped ? 'Grouped' : 'Raw'}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7 text-xs"
        onClick={onToggleAutoScroll}
      >
        Auto-scroll: {autoScroll ? 'On' : 'Off'}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7 text-xs"
        onClick={onReload}
      >
        <RefreshCw className="mr-1 h-3 w-3" />
        Reload
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7 text-xs"
        onClick={onDownload}
        disabled={!hasEntries}
      >
        <Download className="mr-1 h-3 w-3" />
        .log
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7 text-xs"
        onClick={onCopy}
        disabled={!hasEntries}
      >
        {copied ? (
          <Check className="mr-1 h-3 w-3 text-emerald-500" />
        ) : (
          <Copy className="mr-1 h-3 w-3" />
        )}
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}

function LogEntriesBody({
  collapsedSteps,
  entries,
  grouped,
  jobStatus,
  onToggleStep,
}: {
  collapsedSteps: Set<string>;
  entries: LogEntry[];
  grouped: boolean;
  jobStatus: PipelineJob['status'];
  onToggleStep: (key: string) => void;
}) {
  if (entries.length === 0) {
    return <p className="text-zinc-500">{emptyLogMessage(jobStatus)}</p>;
  }
  if (grouped) {
    return (
      <GroupedLogsBody
        entries={entries}
        collapsedSteps={collapsedSteps}
        onToggleStep={onToggleStep}
      />
    );
  }
  return entries.map((entry, idx) => (
    <div
      key={entry.id}
      className="group flex gap-3 rounded px-1.5 whitespace-pre-wrap break-all hover:bg-white/[0.04]"
    >
      <span className="w-8 shrink-0 select-none text-right text-zinc-600 tabular-nums">
        {idx + 1}
      </span>
      <span className="w-24 shrink-0 select-none truncate text-indigo-400/80">
        [{entry.step}]
      </span>
      <span className="flex-1 text-zinc-100">
        <AnsiLine text={entry.data} />
      </span>
    </div>
  ));
}

export function LiveLogViewer({
  canRerun = false,
  job,
  onRerun,
  rerunError,
  rerunPending = false,
}: {
  canRerun?: boolean;
  job: PipelineJob;
  onRerun?: () => void;
  rerunError?: string | null;
  rerunPending?: boolean;
}) {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [streamState, setStreamState] = useState<StreamState>('idle');
  const [selectedStep, setSelectedStep] = useState<string>('ALL');
  const [search, setSearch] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const [grouped, setGrouped] = useState(true);
  const [collapsedSteps, setCollapsedSteps] = useState<Set<string>>(
    () => new Set(),
  );
  const [copied, setCopied] = useState(false);
  const [reconnectSeed, setReconnectSeed] = useState(0);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [selectedAttempt, setSelectedAttempt] = useState<number | null>(null);

  const lastEventIdRef = useRef<string>('');
  const seenIdsRef = useRef<Set<string>>(new Set());
  const scrollRef = useRef<HTMLDivElement>(null);

  const latestAttempt = job.attempt > 0 ? job.attempt : 1;
  const attempt =
    selectedAttempt !== null && selectedAttempt <= latestAttempt
      ? selectedAttempt
      : latestAttempt;
  const viewingHistoricalAttempt = attempt < latestAttempt;

  useEffect(() => {
    setSelectedAttempt(null);
  }, [job.id, latestAttempt]);

  const attemptsQuery = useQuery({
    enabled: job.attempt > 0,
    queryFn: () => api.listJobAttempts(job.id),
    queryKey: ['job-attempts', job.id, job.attempt, job.status],
  });

  const artifactsQuery = useQuery({
    queryFn: () => api.listJobArtifacts(job.id),
    queryKey: ['job-artifacts', job.id, job.attempt, job.status],
    refetchInterval: TERMINAL_JOB_STATUSES.has(job.status) ? false : 5000,
  });

  useEffect(() => {
    setEntries([]);
    setSelectedStep('ALL');
    setSearch('');
    lastEventIdRef.current = '';
    seenIdsRef.current = new Set();

    const shouldSkipStream =
      !viewingHistoricalAttempt &&
      (job.status === 'PENDING' ||
        job.status === 'SKIPPED' ||
        job.status === 'QUEUED');
    if (shouldSkipStream) {
      setStreamState('idle');
      return;
    }

    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let active = true;

    const scheduleRetry = (delayMs: number) => {
      if (TERMINAL_JOB_STATUSES.has(job.status)) {
        return;
      }
      retryTimer = setTimeout(() => {
        if (active) {
          connect().catch(() => null);
        }
      }, delayMs);
    };

    const connect = async () => {
      setStreamState('connecting');
      const headers = new Headers();
      if (lastEventIdRef.current) {
        headers.set('Last-Event-ID', lastEventIdRef.current);
      }

      try {
        const response = await fetch(api.logStreamUrl(job.id, attempt), {
          credentials: 'include',
          headers,
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error(`Stream returned ${response.status}`);
        }
        setStreamState('streaming');

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let receivedDone = false;

        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf('\n\n');
          while (boundary !== -1) {
            const frame = parseSseFrame(buffer.slice(0, boundary));
            buffer = buffer.slice(boundary + 2);
            boundary = buffer.indexOf('\n\n');

            if (frame.eventId) {
              lastEventIdRef.current = frame.eventId;
            }
            if (frame.kind === 'done') {
              receivedDone = true;
              setStreamState('done');
              break;
            }
            if (
              frame.kind === 'log' &&
              !seenIdsRef.current.has(frame.entry.id)
            ) {
              seenIdsRef.current.add(frame.entry.id);
              setEntries((prev) => [...prev, frame.entry]);
            }
          }
          if (receivedDone) {
            break;
          }
        }

        if (active && !receivedDone) {
          if (TERMINAL_JOB_STATUSES.has(job.status)) {
            setStreamState('done');
          } else {
            scheduleRetry(2000);
          }
        }
      } catch {
        if (!active || controller.signal.aborted) {
          return;
        }
        setStreamState('error');
        scheduleRetry(3000);
      }
    };

    connect().catch(() => null);

    return () => {
      active = false;
      if (retryTimer) {
        clearTimeout(retryTimer);
      }
      controller.abort();
    };
  }, [attempt, job.id, job.status, reconnectSeed, viewingHistoricalAttempt]);

  const steps = useMemo(() => {
    const unique = new Set<string>();
    for (const entry of entries) {
      unique.add(entry.step);
    }
    return [...unique];
  }, [entries]);

  const visibleEntries = useMemo(() => {
    const query = search.trim().toLowerCase();
    return entries.filter((entry) => {
      if (selectedStep !== 'ALL' && entry.step !== selectedStep) {
        return false;
      }
      if (query && !entry.data.toLowerCase().includes(query)) {
        return false;
      }
      return true;
    });
  }, [entries, search, selectedStep]);

  useEffect(() => {
    if (autoScroll && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [autoScroll, visibleEntries]);

  const copyLogs = async () => {
    const text = visibleEntries.map((entry) => entry.data).join('');
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const downloadRawLogs = () => {
    const text = visibleEntries.map((entry) => entry.data).join('');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${job.name}-attempt-${attempt}.log`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const attempts = attemptsQuery.data ?? [];
  const activeAttemptMeta = attempts.find((item) => item.attempt === attempt);

  const handleDownload = async (artifactId: string) => {
    setDownloadError(null);
    try {
      const { downloadUrl } = await api.getArtifactDownload(artifactId);
      globalThis.open(downloadUrl, '_blank', 'noopener,noreferrer');
    } catch (error) {
      setDownloadError(
        error instanceof Error ? error.message : 'Could not fetch download URL',
      );
    }
  };

  return (
    <div className="space-y-4">
      <div className="overflow-hidden rounded-xl border border-border/80 bg-card shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/80 bg-muted/20 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/12 text-primary">
              <Terminal className="h-3.5 w-3.5" />
            </div>
            <span className="font-mono text-sm font-semibold">{job.name}</span>
            <StatusBadge status={job.status} />
            {attempts.length > 1 ? (
              <select
                aria-label="Select job attempt"
                value={attempt}
                onChange={(event) =>
                  setSelectedAttempt(Number(event.target.value))
                }
                className="h-7 rounded-md border border-border/80 bg-background/80 px-2 font-mono text-[11px] text-foreground"
              >
                {attempts.map((item) => (
                  <option key={item.attempt} value={item.attempt}>
                    {formatAttemptLabel(item, latestAttempt)}
                  </option>
                ))}
              </select>
            ) : (
              <span className="rounded-md border border-border/80 bg-background/60 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                attempt #{attempt}
              </span>
            )}
            {activeAttemptMeta?.runnerName ? (
              <span className="rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                {activeAttemptMeta.runnerName}
              </span>
            ) : null}
            {job.startedAt ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground">
                <Clock className="h-3 w-3" />
                <LiveDuration
                  startedAt={job.startedAt}
                  finishedAt={job.finishedAt}
                  active={job.status === 'RUNNING'}
                />
              </span>
            ) : null}
          </div>

          <LogHeaderControls
            autoScroll={autoScroll}
            canRerun={canRerun}
            copied={copied}
            grouped={grouped}
            hasEntries={visibleEntries.length > 0}
            rerunPending={rerunPending}
            streamState={streamState}
            onRerun={onRerun}
            onToggleGrouped={() => setGrouped((prev) => !prev)}
            onToggleAutoScroll={() => setAutoScroll((prev) => !prev)}
            onReload={() => setReconnectSeed((n) => n + 1)}
            onDownload={downloadRawLogs}
            onCopy={() => {
              copyLogs().catch(() => null);
            }}
          />
        </div>

        {rerunError ? (
          <div className="border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive">
            {rerunError}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-1.5 border-b border-border/80 bg-muted/10 px-4 py-2">
          <button
            type="button"
            onClick={() => setSelectedStep('ALL')}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
              selectedStep === 'ALL'
                ? 'bg-primary text-primary-foreground shadow-xs'
                : 'text-muted-foreground hover:bg-accent hover:text-foreground'
            }`}
          >
            All steps ({entries.length})
          </button>
          {steps.map((step) => (
            <button
              key={step}
              type="button"
              onClick={() => setSelectedStep(step)}
              className={`rounded-md px-2.5 py-1 font-mono text-xs transition ${
                selectedStep === step
                  ? 'bg-primary text-primary-foreground shadow-xs'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              {step}
            </button>
          ))}
          <div className="relative ml-auto w-full sm:w-60">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Filter output..."
              className="h-7 bg-background/80 pl-8 text-xs"
            />
          </div>
        </div>

        <div
          ref={scrollRef}
          className="h-[460px] overflow-auto bg-[#09090d] p-4 font-mono text-xs leading-6 text-zinc-100"
        >
          <LogEntriesBody
            entries={visibleEntries}
            grouped={grouped}
            jobStatus={job.status}
            collapsedSteps={collapsedSteps}
            onToggleStep={(key) =>
              setCollapsedSteps((prev) => {
                const next = new Set(prev);
                if (next.has(key)) {
                  next.delete(key);
                } else {
                  next.add(key);
                }
                return next;
              })
            }
          />
        </div>
      </div>

      <ArtifactsPanel
        artifacts={artifactsQuery.data ?? []}
        downloadError={downloadError}
        onDownload={(artifactId) => {
          handleDownload(artifactId).catch(() => null);
        }}
      />
    </div>
  );
}

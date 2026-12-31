import {
  Ban,
  CheckCircle2,
  CircleDashed,
  Clock,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  SkipForward,
  XCircle,
} from 'lucide-react';
import { useEffect, useState } from 'react';

import type {
  JobStatus,
  PipelineStatus,
  RunnerStatus,
  TrustLevel,
} from '#/lib/api';

type AnyStatus = JobStatus | PipelineStatus | RunnerStatus;

const STATUS_STYLES: Record<
  AnyStatus,
  { badge: string; dot: string; label: string }
> = {
  CANCELED: {
    badge: 'border-zinc-500/30 bg-zinc-500/10 text-zinc-400',
    dot: 'bg-zinc-400',
    label: 'Canceled',
  },
  DRAINING: {
    badge: 'border-amber-500/30 bg-amber-500/10 text-amber-500',
    dot: 'bg-amber-500',
    label: 'Draining',
  },
  FAILED: {
    badge: 'border-red-500/30 bg-red-500/10 text-red-500',
    dot: 'bg-red-500',
    label: 'Failed',
  },
  OFFLINE: {
    badge: 'border-zinc-500/30 bg-zinc-500/10 text-zinc-400',
    dot: 'bg-zinc-400',
    label: 'Offline',
  },
  ONLINE: {
    badge: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500',
    dot: 'bg-emerald-500',
    label: 'Online',
  },
  PENDING: {
    badge: 'border-zinc-500/30 bg-zinc-500/10 text-zinc-400',
    dot: 'bg-zinc-400',
    label: 'Pending',
  },
  QUEUED: {
    badge: 'border-amber-500/30 bg-amber-500/10 text-amber-500',
    dot: 'bg-amber-500',
    label: 'Queued',
  },
  RUNNING: {
    badge: 'border-blue-500/30 bg-blue-500/10 text-blue-500',
    dot: 'bg-blue-500',
    label: 'Running',
  },
  SKIPPED: {
    badge: 'border-zinc-500/30 bg-zinc-500/10 text-zinc-400',
    dot: 'bg-zinc-400',
    label: 'Skipped',
  },
  SUCCEEDED: {
    badge: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500',
    dot: 'bg-emerald-500',
    label: 'Succeeded',
  },
  TIMED_OUT: {
    badge: 'border-orange-500/30 bg-orange-500/10 text-orange-500',
    dot: 'bg-orange-500',
    label: 'Timed Out',
  },
};

export function StatusIcon({
  status,
  className = 'h-3.5 w-3.5',
}: {
  className?: string;
  status: AnyStatus;
}) {
  switch (status) {
    case 'RUNNING': {
      return <Loader2 className={`${className} animate-spin text-blue-500`} />;
    }
    case 'SUCCEEDED':
    case 'ONLINE': {
      return <CheckCircle2 className={`${className} text-emerald-500`} />;
    }
    case 'FAILED': {
      return <XCircle className={`${className} text-red-500`} />;
    }
    case 'TIMED_OUT':
    case 'QUEUED':
    case 'DRAINING': {
      return <Clock className={`${className} text-amber-500`} />;
    }
    case 'CANCELED': {
      return <Ban className={`${className} text-zinc-400`} />;
    }
    case 'SKIPPED': {
      return <SkipForward className={`${className} text-zinc-400`} />;
    }
    default: {
      return <CircleDashed className={`${className} text-zinc-400`} />;
    }
  }
}

export function StatusBadge({ status }: { status: AnyStatus }) {
  const style = STATUS_STYLES[status];
  const isLive = status === 'RUNNING' || status === 'ONLINE';
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium tracking-tight ${style.badge}`}
    >
      {isLive ? (
        <span className="relative flex h-2 w-2">
          <span
            className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${style.dot}`}
          />
          <span
            className={`relative inline-flex h-2 w-2 rounded-full ${style.dot}`}
          />
        </span>
      ) : (
        <StatusIcon status={status} className="h-3 w-3" />
      )}
      {style.label}
    </span>
  );
}

export function TrustBadge({ trust }: { trust: TrustLevel }) {
  if (trust === 'trusted') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-500">
        <ShieldCheck className="h-3 w-3" />
        Trusted
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-500">
      <ShieldAlert className="h-3 w-3" />
      Untrusted
    </span>
  );
}

export const shortSha = (sha: string) => sha.slice(0, 7);

export const shortRef = (ref: string) =>
  ref.replace(/^refs\/heads\//, '').replace(/^refs\/tags\//, 'tag:');

export const formatDuration = (
  startedAt: string | null,
  finishedAt: string | null,
  nowMs?: number,
): string => {
  if (!startedAt) {
    return '—';
  }
  const start = new Date(startedAt).getTime();
  const end = finishedAt
    ? new Date(finishedAt).getTime()
    : (nowMs ?? Date.now());
  const totalSeconds = Math.max(0, Math.floor((end - start) / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  return `${minutes}m ${seconds}s`;
};

const clockListeners = new Set<() => void>();
let clockInterval: ReturnType<typeof setInterval> | null = null;

const subscribeClock = (listener: () => void): (() => void) => {
  clockListeners.add(listener);
  if (!clockInterval) {
    clockInterval = setInterval(() => {
      for (const notify of clockListeners) {
        notify();
      }
    }, 1000);
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && clockInterval) {
      clearInterval(clockInterval);
      clockInterval = null;
    }
  };
};

export function LiveDuration({
  active = false,
  className = '',
  finishedAt,
  startedAt,
}: {
  active?: boolean;
  className?: string;
  finishedAt: string | null;
  startedAt: string | null;
}) {
  const isTicking = Boolean(active && startedAt && !finishedAt);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isTicking) {
      return;
    }
    setNowMs(Date.now());
    return subscribeClock(() => setNowMs(Date.now()));
  }, [isTicking]);

  return (
    <span
      className={`font-mono tabular-nums ${className}`.trim()}
      suppressHydrationWarning
    >
      {formatDuration(startedAt, finishedAt, nowMs)}
    </span>
  );
}

export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
};

export const formatTimestamp = (value: string | null): string => {
  if (!value) {
    return 'Never';
  }
  return new Date(value).toLocaleString();
};

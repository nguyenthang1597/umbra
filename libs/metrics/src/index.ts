export const PROMETHEUS_CONTENT_TYPE =
  "text/plain; version=0.0.4; charset=utf-8";

export type Labels = Record<string, string>;

const escapeLabelValue = (value: string): string =>
  value
    .replaceAll("\\", String.raw`\\`)
    .replaceAll("\n", String.raw`\n`)
    .replaceAll('"', String.raw`\"`);

const labelKey = (labels: Labels): string => {
  const entries = Object.entries(labels).toSorted(([a], [b]) =>
    a.localeCompare(b),
  );
  if (entries.length === 0) {
    return "";
  }
  return entries
    .map(([key, value]) => `${key}="${escapeLabelValue(value)}"`)
    .join(",");
};

const formatMetricName = (name: string, serializedLabels: string): string =>
  serializedLabels ? `${name}{${serializedLabels}}` : name;

interface MetricFamily {
  readonly name: string;
  render: () => string[];
}

export class Counter implements MetricFamily {
  public readonly name: string;
  private readonly help: string;
  private readonly values = new Map<string, number>();

  public constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
  }

  public inc(labels: Labels = {}, delta = 1): void {
    if (!Number.isFinite(delta) || delta < 0) {
      return;
    }
    const key = labelKey(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + delta);
  }

  public get(labels: Labels = {}): number {
    return this.values.get(labelKey(labels)) ?? 0;
  }

  public render(): string[] {
    const lines = [
      `# HELP ${this.name} ${this.help}`,
      `# TYPE ${this.name} counter`,
    ];
    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
      return lines;
    }
    for (const [key, value] of [...this.values.entries()].toSorted(([a], [b]) =>
      a.localeCompare(b),
    )) {
      lines.push(`${formatMetricName(this.name, key)} ${value}`);
    }
    return lines;
  }
}

export class Gauge implements MetricFamily {
  public readonly name: string;
  private readonly help: string;
  private readonly values = new Map<string, number>();

  public constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
  }

  public set(value: number, labels: Labels = {}): void {
    if (!Number.isFinite(value)) {
      return;
    }
    this.values.set(labelKey(labels), value);
  }

  public reset(): void {
    this.values.clear();
  }

  public get(labels: Labels = {}): number {
    return this.values.get(labelKey(labels)) ?? 0;
  }

  public render(): string[] {
    const lines = [
      `# HELP ${this.name} ${this.help}`,
      `# TYPE ${this.name} gauge`,
    ];
    for (const [key, value] of [...this.values.entries()].toSorted(([a], [b]) =>
      a.localeCompare(b),
    )) {
      lines.push(`${formatMetricName(this.name, key)} ${value}`);
    }
    return lines;
  }
}

interface HistogramSeries {
  bucketCounts: number[];
  count: number;
  sum: number;
}

export class Histogram implements MetricFamily {
  public readonly name: string;
  private readonly help: string;
  private readonly buckets: number[];
  private readonly series = new Map<string, HistogramSeries>();

  public constructor(name: string, help: string, buckets: number[]) {
    this.name = name;
    this.help = help;
    this.buckets = [...buckets].toSorted((a, b) => a - b);
  }

  public observe(value: number, labels: Labels = {}): void {
    if (!Number.isFinite(value) || value < 0) {
      return;
    }
    const key = labelKey(labels);
    let entry = this.series.get(key);
    if (!entry) {
      entry = {
        bucketCounts: Array.from({ length: this.buckets.length }, () => 0),
        count: 0,
        sum: 0,
      };
      this.series.set(key, entry);
    }
    entry.count += 1;
    entry.sum += value;
    for (let i = 0; i < this.buckets.length; i += 1) {
      if (value <= this.buckets[i]!) {
        entry.bucketCounts[i] = (entry.bucketCounts[i] ?? 0) + 1;
      }
    }
  }

  public snapshot(labels: Labels = {}): { count: number; sum: number } {
    const entry = this.series.get(labelKey(labels));
    return entry ? { count: entry.count, sum: entry.sum } : { count: 0, sum: 0 };
  }

  public render(): string[] {
    const lines = [
      `# HELP ${this.name} ${this.help}`,
      `# TYPE ${this.name} histogram`,
    ];
    for (const [key, entry] of [...this.series.entries()].toSorted(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const prefix = key ? `${key},` : "";
      for (let i = 0; i < this.buckets.length; i += 1) {
        lines.push(
          `${this.name}_bucket{${prefix}le="${this.buckets[i]}"} ${entry.bucketCounts[i]}`,
        );
      }
      lines.push(
        `${this.name}_bucket{${prefix}le="+Inf"} ${entry.count}`,
        `${formatMetricName(`${this.name}_sum`, key)} ${entry.sum}`,
        `${formatMetricName(`${this.name}_count`, key)} ${entry.count}`,
      );
    }
    return lines;
  }
}

export class MetricsRegistry {
  private readonly families: MetricFamily[] = [];

  public counter(name: string, help: string): Counter {
    const metric = new Counter(name, help);
    this.families.push(metric);
    return metric;
  }

  public gauge(name: string, help: string): Gauge {
    const metric = new Gauge(name, help);
    this.families.push(metric);
    return metric;
  }

  public histogram(name: string, help: string, buckets: number[]): Histogram {
    const metric = new Histogram(name, help, buckets);
    this.families.push(metric);
    return metric;
  }

  public render(): string {
    return `${this.families.flatMap((family) => family.render()).join("\n")}\n`;
  }
}

/** Creates the standard Umbra operational metrics registry. */
export const createUmbraMetrics = () => {
  const registry = new MetricsRegistry();

  const queueWaitSeconds = registry.histogram(
    "umbra_job_queue_wait_seconds",
    "Time in seconds a job spent queued before being claimed by a runner.",
    [0.5, 1, 5, 15, 30, 60, 120, 300, 600, 1800],
  );
  const claimLatencySeconds = registry.histogram(
    "umbra_job_claim_latency_seconds",
    "Duration in seconds of a PostgreSQL job claim transaction.",
    [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  );
  const leaseExpiriesTotal = registry.counter(
    "umbra_job_lease_expiries_total",
    "Total number of running job leases expired by the sweeper.",
  );
  const jobTimeoutsTotal = registry.counter(
    "umbra_job_timeouts_total",
    "Total number of jobs timed out by the sweeper.",
  );
  const fleetSize = registry.gauge(
    "umbra_fleet_size",
    "Current number of runners by provider and state.",
  );
  const jobsActive = registry.gauge(
    "umbra_jobs_active",
    "Current number of non-terminal jobs by status.",
  );
  const oldestQueuedWaitSeconds = registry.gauge(
    "umbra_queue_oldest_wait_seconds",
    "Age in seconds of the oldest currently queued job.",
  );
  const retentionDeletedTotal = registry.counter(
    "umbra_retention_deleted_total",
    "Total number of records or objects deleted by retention sweeps.",
  );
  const ec2LaunchesTotal = registry.counter(
    "umbra_ec2_launches_total",
    "Total number of ephemeral EC2 runner instances launched.",
  );
  const ec2TerminationsTotal = registry.counter(
    "umbra_ec2_terminations_total",
    "Total number of ephemeral EC2 runner instances terminated.",
  );

  return {
    claimLatencySeconds,
    ec2LaunchesTotal,
    ec2TerminationsTotal,
    fleetSize,
    jobTimeoutsTotal,
    jobsActive,
    leaseExpiriesTotal,
    oldestQueuedWaitSeconds,
    queueWaitSeconds,
    registry,
    render: () => registry.render(),
    retentionDeletedTotal,
  };
};

export type UmbraMetrics = ReturnType<typeof createUmbraMetrics>;

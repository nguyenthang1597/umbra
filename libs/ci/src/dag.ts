import type { jobStatus, pipelineStatus } from "@libs/database/schema";

export type JobStatus = (typeof jobStatus.enumValues)[number];
export type PipelineStatus = (typeof pipelineStatus.enumValues)[number];

export interface DagJob {
  id: string;
  status: JobStatus;
}

export interface DagEdge {
  jobId: string;
  dependsOnJobId: string;
}

const UNSUCCESSFUL = new Set<JobStatus>([
  "FAILED",
  "CANCELED",
  "TIMED_OUT",
  "SKIPPED",
]);

const isFinished = (status: JobStatus) =>
  status === "SUCCEEDED" || UNSUCCESSFUL.has(status);

const rollup = (statuses: JobStatus[]): PipelineStatus => {
  if (statuses.every((status) => isFinished(status))) {
    if (statuses.includes("FAILED") || statuses.includes("TIMED_OUT")) {
      return "FAILED";
    }
    return statuses.includes("CANCELED") ? "CANCELED" : "SUCCEEDED";
  }
  const started = statuses.some(
    (status) => status === "RUNNING" || isFinished(status),
  );
  return started ? "RUNNING" : "PENDING";
};

/** Decides which waiting jobs to queue or skip, and the pipeline's status. */
export const planAdvance = (jobs: DagJob[], edges: DagEdge[]) => {
  const statuses = new Map(jobs.map((job) => [job.id, job.status]));
  const parents = Map.groupBy(edges, (edge) => edge.jobId);
  const parentStatuses = (id: string) =>
    (parents.get(id) ?? []).map((edge) => statuses.get(edge.dependsOnJobId)!);

  const skip: string[] = [];
  let skipped = true;
  // A skipped job makes its own children unreachable, at any depth.
  while (skipped) {
    skipped = false;
    for (const [id, status] of statuses) {
      if (
        status === "PENDING" &&
        parentStatuses(id).some((parent) => UNSUCCESSFUL.has(parent))
      ) {
        statuses.set(id, "SKIPPED");
        skip.push(id);
        skipped = true;
      }
    }
  }

  const queue = jobs
    .map((job) => job.id)
    .filter(
      (id) =>
        statuses.get(id) === "PENDING" &&
        parentStatuses(id).every((parent) => parent === "SUCCEEDED"),
    );
  for (const id of queue) {
    statuses.set(id, "QUEUED");
  }

  return { pipelineStatus: rollup([...statuses.values()]), queue, skip };
};

/** Returns all job IDs that transitively depend on `rootJobId`. */
export const findTransitiveDependents = (
  rootJobId: string,
  edges: DagEdge[],
): string[] => {
  const children = Map.groupBy(edges, (edge) => edge.dependsOnJobId);
  const visited = new Set<string>();
  const queue = [rootJobId];

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const edge of children.get(current) ?? []) {
      if (!visited.has(edge.jobId) && edge.jobId !== rootJobId) {
        visited.add(edge.jobId);
        queue.push(edge.jobId);
      }
    }
  }

  return [...visited];
};

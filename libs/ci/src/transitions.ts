import type { Database } from "@libs/database";

import {
  jobAttempts,
  jobDependencies,
  jobs,
  pipelines,
} from "@libs/database/schema";
import { and, eq, inArray, sql } from "drizzle-orm";

import { planAdvance } from "./dag";
import { enqueuePipelineNotifications } from "./notifications";

export type { Database } from "@libs/database";
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type Job = typeof jobs.$inferSelect;

/** Identifies one attempt. Every runner write is conditional on all of it. */
export interface Lease {
  jobId: string;
  runnerId: string;
  attempt: number;
}

export const LEASE_SECONDS = 60;
export const leaseDeadline = () =>
  sql`now() + make_interval(secs => ${LEASE_SECONDS})`;

export const holdsLease = ({ jobId, runnerId, attempt }: Lease) =>
  and(
    eq(jobs.id, jobId),
    eq(jobs.runnerId, runnerId),
    eq(jobs.attempt, attempt),
    eq(jobs.status, "RUNNING"),
  );

/**
 * Must be taken before changing job states. Without it two parents finishing at
 * once can each see the other as unfinished, and the child waits forever.
 */
export const lockPipeline = (tx: Transaction, pipelineId: string) =>
  tx
    .select({ id: pipelines.id })
    .from(pipelines)
    .where(eq(pipelines.id, pipelineId))
    .for("update");

/** Queues and skips what is now decided. Requires the pipeline lock. */
export const advancePipeline = async (tx: Transaction, pipelineId: string) => {
  const current = await tx
    .select({ id: jobs.id, status: jobs.status })
    .from(jobs)
    .where(eq(jobs.pipelineId, pipelineId));
  // An invalid pipeline file leaves no jobs, and must stay FAILED.
  if (current.length === 0) {
    return { queued: [] as string[] };
  }
  const edges = await tx
    .select({
      dependsOnJobId: jobDependencies.dependsOnJobId,
      jobId: jobDependencies.jobId,
    })
    .from(jobDependencies)
    .where(eq(jobDependencies.pipelineId, pipelineId));

  const plan = planAdvance(current, edges);

  if (plan.queue.length > 0) {
    await tx
      .update(jobs)
      .set({ queuedAt: sql`now()`, status: "QUEUED" })
      .where(inArray(jobs.id, plan.queue));
  }
  if (plan.skip.length > 0) {
    await tx
      .update(jobs)
      .set({ finishedAt: sql`now()`, status: "SKIPPED" })
      .where(inArray(jobs.id, plan.skip));
  }

  const active =
    plan.pipelineStatus === "PENDING" || plan.pipelineStatus === "RUNNING";
  const [previous] = await tx
    .select({ status: pipelines.status })
    .from(pipelines)
    .where(eq(pipelines.id, pipelineId));

  await tx
    .update(pipelines)
    .set({
      finishedAt: active ? null : sql`coalesce(${pipelines.finishedAt}, now())`,
      status: plan.pipelineStatus,
    })
    .where(eq(pipelines.id, pipelineId));

  if (!active && previous && previous.status !== plan.pipelineStatus) {
    await enqueuePipelineNotifications(tx, {
      pipelineId,
      status: plan.pipelineStatus as "FAILED" | "SUCCEEDED" | "CANCELED",
    });
  }

  return { queued: plan.queue };
};

export const closeAttempt = (
  tx: Transaction,
  job: Pick<Job, "id" | "attempt">,
  result: { exitCode?: number; failureReason?: string },
) =>
  tx
    .update(jobAttempts)
    .set({ ...result, finishedAt: sql`now()` })
    .where(
      and(eq(jobAttempts.jobId, job.id), eq(jobAttempts.attempt, job.attempt)),
    );

/** Retries the job if it may. Returns whether it was queued again. */
export const failForInfrastructure = async (
  tx: Transaction,
  job: Job,
  failureReason: string,
) => {
  const retry = !job.cancelRequestedAt && job.attempt < job.maxAttempts;

  await tx
    .update(jobs)
    .set(
      retry
        ? {
            leaseExpiresAt: null,
            queuedAt: sql`now()`,
            runnerId: null,
            startedAt: null,
            status: "QUEUED",
          }
        : {
            finishedAt: sql`now()`,
            status: job.cancelRequestedAt ? "CANCELED" : "FAILED",
          },
    )
    .where(eq(jobs.id, job.id));
  await closeAttempt(tx, job, { failureReason });

  return retry;
};

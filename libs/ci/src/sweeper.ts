import { jobs } from "@libs/database/schema";
import { and, eq, or, sql } from "drizzle-orm";

import {
  advancePipeline,
  closeAttempt,
  failForInfrastructure,
  lockPipeline,
  type Database,
} from "./transitions";

const BATCH_SIZE = 500;

// All compared with the database clock, which also set these timestamps.
const lostLease = sql<boolean>`(${jobs.status} = 'RUNNING' AND ${jobs.leaseExpiresAt} < now())`;
const ranTooLong = sql<boolean>`(${jobs.status} = 'RUNNING' AND ${jobs.startedAt} + make_interval(secs => ${jobs.timeoutSeconds}) < now())`;
const queuedTooLong = sql<boolean>`(${jobs.status} = 'QUEUED' AND ${jobs.queuedAt} + make_interval(secs => ${jobs.queueTimeoutSeconds}) < now())`;
const overdue = or(lostLease, ranTooLong, queuedTooLong);

export type SweepReason = "lease_expired" | "queue_timeout" | "run_timeout";

export interface SweptJob {
  attempt: number;
  job_id: string;
  reason: SweepReason;
  retried: boolean;
}

const sweepJob = (db: Database, jobId: string, pipelineId: string) =>
  db.transaction(async (tx) => {
    await lockPipeline(tx, pipelineId);
    // Checked again under the lock: a heartbeat may have arrived.
    const [row] = await tx
      .select({ job: jobs, queuedTooLong, ranTooLong })
      .from(jobs)
      .where(and(eq(jobs.id, jobId), overdue))
      .for("update");
    if (!row) {
      return { queued: [] as string[], settled: null as SweptJob | null };
    }
    const { job } = row;

    const retried: string[] = [];
    let reason: SweepReason;
    if (row.ranTooLong || row.queuedTooLong) {
      reason = row.ranTooLong ? "run_timeout" : "queue_timeout";
      await tx
        .update(jobs)
        .set({ finishedAt: sql`now()`, status: "TIMED_OUT" })
        .where(eq(jobs.id, job.id));
      if (row.ranTooLong) {
        await closeAttempt(tx, job, { failureReason: "run_timeout" });
      }
    } else {
      reason = "lease_expired";
      if (await failForInfrastructure(tx, job, "lease_expired")) {
        retried.push(job.id);
      }
    }

    const { queued } = await advancePipeline(tx, pipelineId);
    return {
      queued: [...retried, ...queued],
      settled: {
        attempt: job.attempt,
        job_id: job.id,
        reason,
        retried: retried.length > 0,
      },
    };
  });

/**
 * Settles lost leases and timeouts. Safe to run from several processes. A job
 * that fails to settle is reported and does not hold up the others.
 */
export const sweepJobs = async (db: Database) => {
  const candidates = await db
    .select({ id: jobs.id, pipelineId: jobs.pipelineId })
    .from(jobs)
    .where(overdue)
    .limit(BATCH_SIZE);

  const queued: string[] = [];
  const settled: SweptJob[] = [];
  const errors: unknown[] = [];
  let leaseExpiries = 0;
  let runTimeouts = 0;
  let queueTimeouts = 0;

  for (const { id, pipelineId } of candidates) {
    try {
      const outcome = await sweepJob(db, id, pipelineId);
      queued.push(...outcome.queued);
      if (outcome.settled) {
        settled.push(outcome.settled);
        if (outcome.settled.reason === "lease_expired") {
          leaseExpiries += 1;
        } else if (outcome.settled.reason === "run_timeout") {
          runTimeouts += 1;
        } else {
          queueTimeouts += 1;
        }
      }
    } catch (error) {
      errors.push(error);
    }
  }
  return {
    errors,
    leaseExpiries,
    queueTimeouts,
    queued,
    runTimeouts,
    settled,
  };
};

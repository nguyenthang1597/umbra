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

const sweepJob = (db: Database, jobId: string, pipelineId: string) =>
  db.transaction(async (tx) => {
    await lockPipeline(tx, pipelineId);
    // Checked again under the lock: a heartbeat may have arrived.
    const [row] = await tx
      .select({ job: jobs, ranTooLong, queuedTooLong })
      .from(jobs)
      .where(and(eq(jobs.id, jobId), overdue))
      .for("update");
    if (!row) {
      return [];
    }
    const { job } = row;

    const retried: string[] = [];
    if (row.ranTooLong || row.queuedTooLong) {
      await tx
        .update(jobs)
        .set({ finishedAt: sql`now()`, status: "TIMED_OUT" })
        .where(eq(jobs.id, job.id));
      if (row.ranTooLong) {
        await closeAttempt(tx, job, { failureReason: "run_timeout" });
      }
    } else if (await failForInfrastructure(tx, job, "lease_expired")) {
      retried.push(job.id);
    }

    const { queued } = await advancePipeline(tx, pipelineId);
    return [...retried, ...queued];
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
  const errors: unknown[] = [];
  for (const { id, pipelineId } of candidates) {
    try {
      queued.push(...(await sweepJob(db, id, pipelineId)));
    } catch (error) {
      errors.push(error);
    }
  }
  return { errors, queued };
};

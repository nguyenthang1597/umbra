import { jobs, pipelines } from "@libs/database/schema";
import { eq, sql } from "drizzle-orm";

import {
  advancePipeline,
  closeAttempt,
  failForInfrastructure,
  holdsLease,
  leaseDeadline,
  lockPipeline,
  type Database,
  type Lease,
} from "./transitions";

export type LeaseSignal = "continue" | "cancel" | "abort";

/** `abort` means the attempt is no longer this runner's: stop and discard. */
export const renewLease = async (
  db: Database,
  lease: Lease,
): Promise<LeaseSignal> => {
  const [job] = await db
    .update(jobs)
    .set({ leaseExpiresAt: leaseDeadline() })
    .where(holdsLease(lease))
    .returning({ cancelRequestedAt: jobs.cancelRequestedAt });
  if (!job) {
    return "abort";
  }
  return job.cancelRequestedAt ? "cancel" : "continue";
};

export interface JobResult {
  outcome: "SUCCEEDED" | "FAILED" | "CANCELED" | "INFRASTRUCTURE_FAILURE";
  exitCode?: number;
  failureReason?: string;
}

export const finishJob = (
  db: Database,
  lease: Lease,
  { outcome, exitCode, failureReason }: JobResult,
) =>
  db.transaction(async (tx) => {
    const rejected = {
      accepted: false,
      organizationId: undefined as string | undefined,
      projectId: undefined as string | undefined,
      queued: [] as string[],
    };
    const [found] = await tx
      .select({
        organizationId: jobs.organizationId,
        pipelineId: jobs.pipelineId,
        projectId: pipelines.projectId,
      })
      .from(jobs)
      .innerJoin(pipelines, eq(pipelines.id, jobs.pipelineId))
      .where(holdsLease(lease));
    if (!found) {
      return rejected;
    }
    await lockPipeline(tx, found.pipelineId);
    // The attempt may have been swept while waiting for the lock.
    const [job] = await tx
      .select()
      .from(jobs)
      .where(holdsLease(lease))
      .for("update");
    if (!job) {
      return rejected;
    }

    const retried: string[] = [];
    // A runner that stops a job nobody canceled is shutting down.
    if (
      outcome === "INFRASTRUCTURE_FAILURE" ||
      (outcome === "CANCELED" && !job.cancelRequestedAt)
    ) {
      const reason = failureReason ?? "runner_stopped";
      if (await failForInfrastructure(tx, job, reason)) {
        retried.push(job.id);
      }
    } else {
      await tx
        .update(jobs)
        .set({ finishedAt: sql`now()`, status: outcome })
        .where(eq(jobs.id, job.id));
      await closeAttempt(tx, job, { exitCode, failureReason });
    }

    const { queued } = await advancePipeline(tx, found.pipelineId);
    return {
      accepted: true,
      organizationId: found.organizationId,
      projectId: found.projectId,
      queued: [...retried, ...queued],
    };
  });

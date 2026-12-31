import {
  jobAttempts,
  jobs,
  organizationLimits,
  pipelines,
  runners,
} from "@libs/database/schema";
import { and, arrayContained, asc, desc, eq, sql } from "drizzle-orm";

import { leaseDeadline, type Database, type Transaction } from "./transitions";

const MAX_TRIES = 5;
const LOST_RACE = Symbol("lost race");

const tryClaim = async (tx: Transaction, runnerId: string) => {
  // Serializes one runner's claims, which the one-shot check depends on.
  const [runner] = await tx
    .select()
    .from(runners)
    .where(eq(runners.id, runnerId))
    .for("update");
  if (!runner || runner.status === "DRAINING" || runner.revokedAt !== null) {
    return;
  }
  if (runner.isOneShot) {
    const used = await tx.$count(
      jobAttempts,
      eq(jobAttempts.runnerId, runnerId),
    );
    if (used > 0) {
      return;
    }
  }

  const eligible = and(
    eq(jobs.status, "QUEUED"),
    runner.labels.length > 0
      ? arrayContained(jobs.requiredTags, runner.labels)
      : sql`cardinality(${jobs.requiredTags}) = 0`,
    runner.organizationId
      ? eq(jobs.organizationId, runner.organizationId)
      : eq(organizationLimits.allowGlobalFleet, true),
    runner.isOneShot && runner.isolationTier === "dind-vm"
      ? undefined
      : eq(pipelines.trust, "trusted"),
  );
  const nextJob = () =>
    tx
      .select({ id: jobs.id, organizationId: jobs.organizationId })
      .from(jobs)
      .innerJoin(pipelines, eq(pipelines.id, jobs.pipelineId))
      .innerJoin(
        organizationLimits,
        eq(organizationLimits.organizationId, jobs.organizationId),
      );
  const order = [desc(jobs.priority), asc(jobs.queuedAt)];

  const [candidate] = await nextJob()
    .where(
      and(
        eligible,
        sql`(SELECT count(*) FROM jobs AS running WHERE running.organization_id = ${jobs.organizationId} AND running.status = 'RUNNING') < ${organizationLimits.maxConcurrentJobs}`,
      ),
    )
    .orderBy(...order)
    .limit(1);
  if (!candidate) {
    return;
  }
  const { organizationId } = candidate;

  // The count above can be stale. Recount with the organization locked.
  const [limits] = await tx
    .select({ max: organizationLimits.maxConcurrentJobs })
    .from(organizationLimits)
    .where(eq(organizationLimits.organizationId, organizationId))
    .for("update");
  const running = await tx.$count(
    jobs,
    and(eq(jobs.organizationId, organizationId), eq(jobs.status, "RUNNING")),
  );
  if (running >= limits!.max) {
    return LOST_RACE;
  }

  const [locked] = await nextJob()
    .where(and(eligible, eq(jobs.organizationId, organizationId)))
    .orderBy(...order)
    .limit(1)
    .for("update", { of: jobs, skipLocked: true });
  if (!locked) {
    return LOST_RACE;
  }

  const [job] = await tx
    .update(jobs)
    .set({
      attempt: sql`${jobs.attempt} + 1`,
      leaseExpiresAt: leaseDeadline(),
      runnerId,
      startedAt: sql`now()`,
      status: "RUNNING",
    })
    .where(eq(jobs.id, locked.id))
    .returning();
  await tx.insert(jobAttempts).values({
    attempt: job!.attempt,
    jobId: job!.id,
    organizationId,
    runnerId,
  });
  await tx
    .update(runners)
    .set({ lastHeartbeatAt: sql`now()`, status: "ONLINE" })
    .where(eq(runners.id, runnerId));
  const [pipeline] = await tx
    .select()
    .from(pipelines)
    .where(eq(pipelines.id, job!.pipelineId));

  return { job: job!, pipeline: pipeline! };
};

/** Leases the next job this runner may run, if there is one. */
export const claimJob = async (db: Database, runnerId: string) => {
  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    // A new transaction each time releases the locks, so claims can't deadlock.
    const claim = await db.transaction((tx) => tryClaim(tx, runnerId));
    if (claim === LOST_RACE) {
      continue;
    }
    if (claim) {
      // Outside the transaction: holding a job lock while waiting for the
      // Pipeline lock would deadlock with cancellation.
      await db
        .update(pipelines)
        .set({ status: "RUNNING" })
        .where(
          and(
            eq(pipelines.id, claim.pipeline.id),
            eq(pipelines.status, "PENDING"),
          ),
        );
    }
    return claim;
  }
};

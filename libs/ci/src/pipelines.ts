import {
  jobDependencies,
  jobs,
  organizationLimits,
  pipelines,
} from "@libs/database/schema";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";

import { findTransitiveDependents } from "./dag";
import { enqueuePipelineNotifications } from "./notifications";
import { parsePipelineFile, resolveConcurrencyGroup } from "./pipeline-file";
import {
  advancePipeline,
  lockPipeline,
  type Database,
  type Transaction,
} from "./transitions";

const DEFAULT_TIMEOUT_SECONDS = 3600;

export type NewPipeline = Pick<
  typeof pipelines.$inferInsert,
  | "organizationId"
  | "projectId"
  | "commitSha"
  | "ref"
  | "triggerType"
  | "triggeredByUserId"
  | "pullRequestNumber"
> & {
  // Required here although the column has a default: the caller must decide.
  trust: "trusted" | "untrusted";
  /** Contents of the pipeline file at `commitSha`. */
  source: string;
};

const cancelPipelineInTx = async (tx: Transaction, pipelineId: string) => {
  await lockPipeline(tx, pipelineId);

  // This goes first: it waits out a claim in progress, and locks every
  // unfinished job against new ones.
  await tx
    .update(jobs)
    .set({
      cancelRequestedAt: sql`coalesce(${jobs.cancelRequestedAt}, now())`,
    })
    .where(
      and(
        eq(jobs.pipelineId, pipelineId),
        inArray(jobs.status, ["PENDING", "QUEUED", "RUNNING"]),
      ),
    );
  await tx
    .update(jobs)
    .set({ finishedAt: sql`now()`, status: "CANCELED" })
    .where(
      and(
        eq(jobs.pipelineId, pipelineId),
        inArray(jobs.status, ["PENDING", "QUEUED"]),
      ),
    );
  await advancePipeline(tx, pipelineId);
};

export const createPipeline = (
  // A transaction works too; this then becomes a savepoint in it.
  db: Pick<Database, "transaction">,
  { source, ...values }: NewPipeline,
) =>
  db.transaction(async (tx) => {
    const parsed = parsePipelineFile(source);
    const error = parsed.ok ? undefined : parsed.error;
    const concurrencyGroup = parsed.ok
      ? resolveConcurrencyGroup(parsed.concurrency, {
          pullRequestNumber: values.pullRequestNumber,
          ref: values.ref,
          triggerType: values.triggerType,
          trust: values.trust,
        })
      : undefined;
    const [pipeline] = await tx
      .insert(pipelines)
      .values({
        ...values,
        concurrencyGroup,
        error,
        finishedAt: parsed.ok ? undefined : sql`now()`,
        status: parsed.ok ? "PENDING" : "FAILED",
      })
      .returning({ id: pipelines.id });
    const pipelineId = pipeline!.id;
    if (!parsed.ok) {
      await enqueuePipelineNotifications(tx, {
        pipelineId,
        status: "FAILED",
      });
      return {
        canceledPipelineIds: [] as string[],
        error,
        pipelineId,
        queued: [] as string[],
      };
    }

    const { organizationId } = values;
    const canceledPipelineIds: string[] = [];
    if (parsed.concurrency?.cancelInProgress && concurrencyGroup) {
      const superseded = await tx
        .select({ id: pipelines.id })
        .from(pipelines)
        .where(
          and(
            eq(pipelines.organizationId, organizationId),
            eq(pipelines.projectId, values.projectId),
            eq(pipelines.concurrencyGroup, concurrencyGroup),
            eq(pipelines.trust, values.trust),
            inArray(pipelines.status, ["PENDING", "RUNNING"]),
            ne(pipelines.id, pipelineId),
          ),
        )
        .orderBy(asc(pipelines.id));
      for (const old of superseded) {
        await cancelPipelineInTx(tx, old.id);
        canceledPipelineIds.push(old.id);
      }
    }

    // The claim query needs this row, both to filter and to lock.
    await tx
      .insert(organizationLimits)
      .values({ organizationId })
      .onConflictDoNothing();
    const [limits] = await tx
      .select({ maxTimeout: organizationLimits.maxJobTimeoutSeconds })
      .from(organizationLimits)
      .where(eq(organizationLimits.organizationId, organizationId));

    const ids = new Map(
      parsed.jobs.map((job) => [job.name, Bun.randomUUIDv7()]),
    );
    await tx.insert(jobs).values(
      parsed.jobs.map((job) => ({
        id: ids.get(job.name)!,
        name: job.name,
        organizationId,
        pipelineId,
        requiredTags: job.requiredTags,
        spec: job.spec,
        timeoutSeconds: Math.min(
          job.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
          limits!.maxTimeout,
        ),
      })),
    );
    const edges = parsed.jobs.flatMap((job) =>
      job.needs.map((need) => ({
        dependsOnJobId: ids.get(need)!,
        jobId: ids.get(job.name)!,
        organizationId,
        pipelineId,
      })),
    );
    if (edges.length > 0) {
      await tx.insert(jobDependencies).values(edges);
    }

    const { queued } = await advancePipeline(tx, pipelineId);
    return { canceledPipelineIds, error, pipelineId, queued };
  });

/** Returns false if the organization has no such pipeline. */
export const cancelPipeline = (
  db: Database,
  {
    organizationId,
    pipelineId,
  }: { organizationId: string; pipelineId: string },
) =>
  db.transaction(async (tx) => {
    const owned = await tx
      .select({ id: pipelines.id })
      .from(pipelines)
      .where(
        and(
          eq(pipelines.id, pipelineId),
          eq(pipelines.organizationId, organizationId),
        ),
      );
    if (owned.length === 0) {
      return false;
    }
    await cancelPipelineInTx(tx, pipelineId);
    return true;
  });

const ACTIVE_JOB_STATUSES = new Set(["PENDING", "QUEUED", "RUNNING"]);

export type RerunJobResult =
  | { ok: true; pipelineId: string; resetJobIds: string[] }
  | {
      ok: false;
      reason:
        | "not_found"
        | "job_active"
        | "dependencies_not_succeeded"
        | "downstream_active";
    };

/**
 * Re-queues a finished job (creating a fresh attempt when claimed) and resets
 * its transitive downstream dependents to PENDING so the DAG re-advances.
 */
export const rerunJob = (
  db: Database,
  {
    jobId,
    organizationId,
  }: { jobId: string; organizationId: string },
): Promise<RerunJobResult> =>
  db.transaction(async (tx) => {
    const [target] = await tx
      .select({ id: jobs.id, pipelineId: jobs.pipelineId })
      .from(jobs)
      .where(and(eq(jobs.id, jobId), eq(jobs.organizationId, organizationId)));
    if (!target) {
      return { ok: false, reason: "not_found" };
    }

    await lockPipeline(tx, target.pipelineId);

    const [pipelineJobs, edges] = await Promise.all([
      tx
        .select({ id: jobs.id, status: jobs.status })
        .from(jobs)
        .where(eq(jobs.pipelineId, target.pipelineId)),
      tx
        .select({
          dependsOnJobId: jobDependencies.dependsOnJobId,
          jobId: jobDependencies.jobId,
        })
        .from(jobDependencies)
        .where(eq(jobDependencies.pipelineId, target.pipelineId)),
    ]);

    const statusById = new Map(pipelineJobs.map((row) => [row.id, row.status]));
    const currentStatus = statusById.get(target.id);
    if (!currentStatus) {
      return { ok: false, reason: "not_found" };
    }
    if (ACTIVE_JOB_STATUSES.has(currentStatus)) {
      return { ok: false, reason: "job_active" };
    }

    const directParents = edges
      .filter((edge) => edge.jobId === target.id)
      .map((edge) => edge.dependsOnJobId);
    if (directParents.some((parentId) => statusById.get(parentId) !== "SUCCEEDED")) {
      return { ok: false, reason: "dependencies_not_succeeded" };
    }

    const downstream = findTransitiveDependents(target.id, edges);
    if (
      downstream.some((depId) => {
        const status = statusById.get(depId);
        return status === "QUEUED" || status === "RUNNING";
      })
    ) {
      return { ok: false, reason: "downstream_active" };
    }

    await tx
      .update(jobs)
      .set({
        cancelRequestedAt: null,
        finishedAt: null,
        leaseExpiresAt: null,
        queuedAt: sql`now()`,
        runnerId: null,
        startedAt: null,
        status: "QUEUED",
      })
      .where(eq(jobs.id, target.id));

    if (downstream.length > 0) {
      await tx
        .update(jobs)
        .set({
          cancelRequestedAt: null,
          finishedAt: null,
          leaseExpiresAt: null,
          queuedAt: null,
          runnerId: null,
          startedAt: null,
          status: "PENDING",
        })
        .where(inArray(jobs.id, downstream));
    }

    await advancePipeline(tx, target.pipelineId);
    return {
      ok: true,
      pipelineId: target.pipelineId,
      resetJobIds: [target.id, ...downstream],
    };
  });

export type RerunPipelineResult =
  | { ok: true; pipelineId: string; queued: string[]; resetJobIds: string[] }
  | {
      ok: false;
      reason: "not_found" | "no_jobs" | "pipeline_active" | "no_failed_jobs";
    };

/**
 * Re-queues a finished pipeline—either all jobs (`failedOnly: false`) or only
 * non-succeeded jobs (`failedOnly: true`)—preserving prior attempt history.
 */
export const rerunPipeline = (
  db: Database,
  {
    failedOnly = false,
    organizationId,
    pipelineId,
  }: { failedOnly?: boolean; organizationId: string; pipelineId: string },
): Promise<RerunPipelineResult> =>
  db.transaction(async (tx) => {
    const [owned] = await tx
      .select({ id: pipelines.id })
      .from(pipelines)
      .where(
        and(
          eq(pipelines.id, pipelineId),
          eq(pipelines.organizationId, organizationId),
        ),
      );
    if (!owned) {
      return { ok: false, reason: "not_found" };
    }

    await lockPipeline(tx, pipelineId);

    const pipelineJobs = await tx
      .select({ id: jobs.id, status: jobs.status })
      .from(jobs)
      .where(eq(jobs.pipelineId, pipelineId));
    if (pipelineJobs.length === 0) {
      return { ok: false, reason: "no_jobs" };
    }
    if (pipelineJobs.some((row) => ACTIVE_JOB_STATUSES.has(row.status))) {
      return { ok: false, reason: "pipeline_active" };
    }

    const toReset = failedOnly
      ? pipelineJobs
          .filter((row) => row.status !== "SUCCEEDED")
          .map((row) => row.id)
      : pipelineJobs.map((row) => row.id);

    if (toReset.length === 0) {
      return { ok: false, reason: "no_failed_jobs" };
    }

    await tx
      .update(jobs)
      .set({
        cancelRequestedAt: null,
        finishedAt: null,
        leaseExpiresAt: null,
        queuedAt: null,
        runnerId: null,
        startedAt: null,
        status: "PENDING",
      })
      .where(inArray(jobs.id, toReset));

    const { queued } = await advancePipeline(tx, pipelineId);
    return {
      ok: true,
      pipelineId,
      queued,
      resetJobIds: toReset,
    };
  });

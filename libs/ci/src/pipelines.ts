import {
  jobDependencies,
  jobs,
  organizationLimits,
  pipelines,
} from "@libs/database/schema";
import { and, eq, inArray, sql } from "drizzle-orm";

import { parsePipelineFile } from "./pipeline-file";
import { advancePipeline, lockPipeline, type Database } from "./transitions";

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

export const createPipeline = (
  // A transaction works too; this then becomes a savepoint in it.
  db: Pick<Database, "transaction">,
  { source, ...values }: NewPipeline,
) =>
  db.transaction(async (tx) => {
    const parsed = parsePipelineFile(source);
    const error = parsed.ok ? undefined : parsed.error;
    const [pipeline] = await tx
      .insert(pipelines)
      .values({
        ...values,
        error,
        finishedAt: parsed.ok ? undefined : sql`now()`,
        status: parsed.ok ? "PENDING" : "FAILED",
      })
      .returning({ id: pipelines.id });
    const pipelineId = pipeline!.id;
    if (!parsed.ok) {
      return { error, pipelineId, queued: [] as string[] };
    }

    const { organizationId } = values;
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
    return { error, pipelineId, queued };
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
    return true;
  });

import { pipelines, projects, scmInstallations } from "@libs/database/schema";
import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";

import type { Database } from "./transitions";

import { fullNameOf, type CheckRun, type Scm } from "./scm";

const BATCH_SIZE = 50;
const CLAIM_SECONDS = 60;
// About a day with the backoff below; a removed installation never recovers.
const MAX_ATTEMPTS = 30;
const MAX_BACKOFF_SECONDS = 3600;

const after = (seconds: number) =>
  sql`now() + make_interval(secs => ${seconds})`;

const claimUnreported = async (db: Database) => {
  const next = db
    .select({ id: pipelines.id })
    .from(pipelines)
    .where(
      and(
        sql`${pipelines.reportedStatus} IS DISTINCT FROM ${pipelines.status}`,
        or(
          isNull(pipelines.reportAfter),
          lt(pipelines.reportAfter, sql`now()`),
        ),
        lt(pipelines.reportAttempts, MAX_ATTEMPTS),
      ),
    )
    .orderBy(pipelines.createdAt)
    .limit(1)
    .for("update", { skipLocked: true });

  const [pipeline] = await db
    .update(pipelines)
    .set({ reportAfter: after(CLAIM_SECONDS) })
    .where(inArray(pipelines.id, next))
    .returning();
  return pipeline;
};

type Pipeline = typeof pipelines.$inferSelect;

const send = async (
  db: Database,
  scm: Scm,
  pipeline: Pipeline,
  detailsBaseUrl?: string,
) => {
  const [target] = await db
    .select({
      installationId: scmInstallations.installationId,
      repoUrl: projects.repoUrl,
      repositoryId: projects.repositoryId,
    })
    .from(projects)
    .innerJoin(
      scmInstallations,
      eq(scmInstallations.id, projects.scmInstallationId),
    )
    .where(
      and(
        eq(projects.id, pipeline.projectId),
        isNull(scmInstallations.suspendedAt),
      ),
    );
  // Nowhere to report to.
  if (!target?.repositoryId) {
    return;
  }

  const repository = {
    fullName: fullNameOf(target.repoUrl),
    installationId: target.installationId,
    repositoryId: target.repositoryId,
  };
  const run: CheckRun = {
    commitSha: pipeline.commitSha,
    detailsUrl: detailsBaseUrl
      ? `${detailsBaseUrl.replace(/\/+$/, "")}/pipelines/${pipeline.id}`
      : undefined,
    externalId: pipeline.id,
    status: pipeline.status,
    summary: pipeline.error ?? `Pipeline ${pipeline.status.toLowerCase()}`,
  };
  if (pipeline.checkRunId) {
    await scm.updateCheckRun(repository, pipeline.checkRunId, run);
    return;
  }
  return scm.createCheckRun(repository, run);
};

/**
 * Sends every pipeline status the SCM has not seen. Failures back off and are
 * retried by a later call. Safe to run from several processes.
 */
export const reportStatuses = async (
  db: Database,
  scm: Scm,
  options?: { detailsBaseUrl?: string },
) => {
  let sent = 0;
  const errors: unknown[] = [];

  for (let handled = 0; handled < BATCH_SIZE; handled += 1) {
    const pipeline = await claimUnreported(db);
    if (!pipeline) {
      break;
    }
    const where = eq(pipelines.id, pipeline.id);
    try {
      const checkRunId = await send(
        db,
        scm,
        pipeline,
        options?.detailsBaseUrl,
      );
      // The status that was sent: a newer one is picked up next time.
      await db
        .update(pipelines)
        .set({
          checkRunId,
          reportAfter: null,
          reportAttempts: 0,
          reportedStatus: pipeline.status,
        })
        .where(where);
      sent += 1;
    } catch (error) {
      errors.push(error);
      const delay = Math.min(
        2 ** pipeline.reportAttempts * 5,
        MAX_BACKOFF_SECONDS,
      );
      await db
        .update(pipelines)
        .set({
          reportAfter: after(delay),
          reportAttempts: pipeline.reportAttempts + 1,
        })
        .where(where);
    }
  }

  return { errors, sent };
};

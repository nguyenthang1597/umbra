import { jobAttempts, runners } from "@libs/database/schema";
import { and, eq, inArray, sql } from "drizzle-orm";

import type { Database } from "./transitions";

export interface Ec2RunnerState {
  id: string;
  name: string;
  status: (typeof runners.$inferSelect)["status"];
  isOneShot: boolean;
  createdAt: Date;
  lastHeartbeatAt: Date | null;
  revokedAt: Date | null;
  attemptCount: number;
  activeAttemptCount: number;
  lastAttemptFinishedAt: Date | null;
}

/**
 * Counts QUEUED jobs that can actually be claimed by global one-shot EC2
 * `dind-vm` runners with `runnerLabels`, respecting `allow_global_fleet` and
 * each organization's `max_concurrent_jobs` headroom.
 */
export const countEligibleGlobalJobs = async (
  db: Database,
  runnerLabels: string[],
): Promise<number> => {
  if (runnerLabels.length === 0) {
    return 0;
  }
  const pgLabels = `{${runnerLabels.map((label) => `"${label.replaceAll("\\", String.raw`\\`).replaceAll('"', String.raw`\"`)}"`).join(",")}}`;
  const rows = await db.execute<{ demand: number }>(sql`
    WITH eligible AS (
      SELECT j.organization_id, COUNT(*)::int AS queued_count
      FROM jobs j
      INNER JOIN organization_limits ol
        ON ol.organization_id = j.organization_id
      WHERE j.status = 'QUEUED'
        AND ol.allow_global_fleet = true
        AND j.required_tags <@ ${pgLabels}::text[]
      GROUP BY j.organization_id
    ),
    running AS (
      SELECT organization_id, COUNT(*)::int AS running_count
      FROM jobs
      WHERE status = 'RUNNING'
      GROUP BY organization_id
    )
    SELECT COALESCE(
      SUM(
        GREATEST(
          0,
          LEAST(
            e.queued_count,
            ol.max_concurrent_jobs - COALESCE(r.running_count, 0)
          )
        )
      ),
      0
    )::int AS demand
    FROM eligible e
    INNER JOIN organization_limits ol
      ON ol.organization_id = e.organization_id
    LEFT JOIN running r
      ON r.organization_id = e.organization_id
  `);
  const [first] = rows;
  return Number(first?.demand ?? 0);
};

/**
 * Loads EC2 runners matching the given runner names alongside their attempt
 * counts so the scaler can classify each instance as booting, idle, busy, or
 * finished.
 */
export const loadEc2RunnersByNames = async (
  db: Database,
  names: string[],
): Promise<Ec2RunnerState[]> => {
  if (names.length === 0) {
    return [];
  }
  const rows = await db
    .select({
      activeAttemptCount: sql<number>`COUNT(${jobAttempts.attempt}) FILTER (WHERE ${jobAttempts.finishedAt} IS NULL)::int`,
      attemptCount: sql<number>`COUNT(${jobAttempts.attempt})::int`,
      createdAt: runners.createdAt,
      id: runners.id,
      isOneShot: runners.isOneShot,
      lastAttemptFinishedAt: sql<Date | null>`MAX(${jobAttempts.finishedAt})`,
      lastHeartbeatAt: runners.lastHeartbeatAt,
      name: runners.name,
      revokedAt: runners.revokedAt,
      status: runners.status,
    })
    .from(runners)
    .leftJoin(jobAttempts, eq(jobAttempts.runnerId, runners.id))
    .where(and(eq(runners.provider, "ec2"), inArray(runners.name, names)))
    .groupBy(runners.id);

  return rows.map((row) => ({
    activeAttemptCount: Number(row.activeAttemptCount),
    attemptCount: Number(row.attemptCount),
    createdAt: row.createdAt,
    id: row.id,
    isOneShot: row.isOneShot,
    lastAttemptFinishedAt: row.lastAttemptFinishedAt
      ? new Date(row.lastAttemptFinishedAt)
      : null,
    lastHeartbeatAt: row.lastHeartbeatAt,
    name: row.name,
    revokedAt: row.revokedAt,
    status: row.status,
  }));
};

/**
 * Atomically revokes an idle runner only if it still has zero job attempts.
 * Serializes against `claimJob` via `FOR UPDATE` on the runner row so an
 * instance being scaled down can never claim a job mid-termination.
 */
export const drainIdleRunnerForTermination = (
  db: Database,
  runnerId: string,
): Promise<boolean> =>
  db.transaction(async (tx) => {
    const [runner] = await tx
      .select({
        id: runners.id,
        revokedAt: runners.revokedAt,
      })
      .from(runners)
      .where(eq(runners.id, runnerId))
      .for("update");
    if (!runner) {
      return false;
    }
    if (runner.revokedAt !== null) {
      return true;
    }
    const attempts = await tx.$count(
      jobAttempts,
      eq(jobAttempts.runnerId, runnerId),
    );
    if (attempts > 0) {
      return false;
    }
    await tx
      .update(runners)
      .set({
        revokedAt: sql`now()`,
        status: "OFFLINE",
        updatedAt: sql`now()`,
      })
      .where(eq(runners.id, runnerId));
    return true;
  });

/** Marks an already-finished or revoked EC2 runner offline before instance termination. */
export const markFinishedRunnerOffline = async (
  db: Database,
  runnerId: string,
): Promise<void> => {
  await db
    .update(runners)
    .set({
      revokedAt: sql`coalesce(${runners.revokedAt}, now())`,
      status: "OFFLINE",
      updatedAt: sql`now()`,
    })
    .where(eq(runners.id, runnerId));
};

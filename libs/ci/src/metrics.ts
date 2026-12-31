import { jobs, runners } from "@libs/database/schema";
import { eq, inArray, isNull, sql } from "drizzle-orm";

import type { Database } from "./transitions";

export interface DatabaseMetricsSnapshot {
  fleet: { count: number; provider: string; status: string }[];
  jobsByStatus: { count: number; status: string }[];
  oldestQueuedWaitSeconds: number;
}

/** Collects live queue depth, oldest queue wait age, and fleet size from PostgreSQL. */
export const collectDatabaseMetrics = async (
  db: Database,
): Promise<DatabaseMetricsSnapshot> => {
  const [fleetRows, jobRows, waitRows] = await Promise.all([
    db
      .select({
        count: sql<number>`COUNT(*)::int`,
        provider: runners.provider,
        status: runners.status,
      })
      .from(runners)
      .where(isNull(runners.revokedAt))
      .groupBy(runners.provider, runners.status),
    db
      .select({
        count: sql<number>`COUNT(*)::int`,
        status: jobs.status,
      })
      .from(jobs)
      .where(inArray(jobs.status, ["PENDING", "QUEUED", "RUNNING"]))
      .groupBy(jobs.status),
    db
      .select({
        waitSeconds: sql<number>`COALESCE(EXTRACT(EPOCH FROM (now() - MIN(${jobs.queuedAt}))), 0)::double precision`,
      })
      .from(jobs)
      .where(eq(jobs.status, "QUEUED")),
  ]);

  const [waitRow] = waitRows;
  return {
    fleet: fleetRows.map((row) => ({
      count: Number(row.count),
      provider: row.provider,
      status: row.status.toLowerCase(),
    })),
    jobsByStatus: jobRows.map((row) => ({
      count: Number(row.count),
      status: row.status,
    })),
    oldestQueuedWaitSeconds: Math.max(0, Number(waitRow?.waitSeconds ?? 0)),
  };
};

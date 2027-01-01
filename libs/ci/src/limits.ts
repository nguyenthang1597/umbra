import {
  jobs,
  organization,
  organizationLimits,
  projects,
  runners,
} from "@libs/database/schema";
import { asc, eq, sql } from "drizzle-orm";

import type { Database } from "./transitions";

const DEFAULT_LIMITS = {
  allowGlobalFleet: false,
  maxArtifactBytes: 1_073_741_824,
  maxCacheBytes: 5_368_709_120,
  maxConcurrentJobs: 10,
  maxJobTimeoutSeconds: 3600,
  maxLogBytes: 104_857_600,
} as const;

export interface OrganizationLimitsPatch {
  allowGlobalFleet?: boolean;
  maxArtifactBytes?: number;
  maxCacheBytes?: number;
  maxConcurrentJobs?: number;
  maxJobTimeoutSeconds?: number;
  maxLogBytes?: number;
}

const limitColumns = {
  allowGlobalFleet: organizationLimits.allowGlobalFleet,
  maxArtifactBytes: organizationLimits.maxArtifactBytes,
  maxCacheBytes: organizationLimits.maxCacheBytes,
  maxConcurrentJobs: organizationLimits.maxConcurrentJobs,
  maxJobTimeoutSeconds: organizationLimits.maxJobTimeoutSeconds,
  maxLogBytes: organizationLimits.maxLogBytes,
  organizationId: organizationLimits.organizationId,
  updatedAt: organizationLimits.updatedAt,
};

/** Returns an organization's limits (creating defaults if needed), or null if the org does not exist. */
export const getOrganizationLimits = async (
  db: Database,
  organizationId: string,
) => {
  const [org] = await db
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, organizationId));
  if (!org) {
    return null;
  }
  await db
    .insert(organizationLimits)
    .values({ organizationId })
    .onConflictDoNothing();
  const [limits] = await db
    .select(limitColumns)
    .from(organizationLimits)
    .where(eq(organizationLimits.organizationId, organizationId));
  return limits ?? null;
};

/** Updates an organization's limits (creating the row if needed), or returns null if the org does not exist. */
export const updateOrganizationLimits = async (
  db: Database,
  organizationId: string,
  patch: OrganizationLimitsPatch,
) => {
  const [org] = await db
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, organizationId));
  if (!org) {
    return null;
  }

  const [updated] = await db
    .insert(organizationLimits)
    .values({ organizationId, ...patch })
    .onConflictDoUpdate({
      set: { ...patch, updatedAt: sql`now()` },
      target: organizationLimits.organizationId,
    })
    .returning(limitColumns);
  return updated ?? null;
};

/** Lists every organization along with its effective limits and live usage counts. */
export const listOrganizationsWithLimits = async (db: Database) => {
  const rows = await db
    .select({
      activeJobs: sql<number>`(
        SELECT count(*)::int FROM ${jobs}
        WHERE ${jobs.organizationId} = ${organization.id}
          AND ${jobs.status} IN ('QUEUED', 'RUNNING')
      )`,
      allowGlobalFleet: organizationLimits.allowGlobalFleet,
      createdAt: organization.createdAt,
      id: organization.id,
      maxArtifactBytes: organizationLimits.maxArtifactBytes,
      maxCacheBytes: organizationLimits.maxCacheBytes,
      maxConcurrentJobs: organizationLimits.maxConcurrentJobs,
      maxJobTimeoutSeconds: organizationLimits.maxJobTimeoutSeconds,
      maxLogBytes: organizationLimits.maxLogBytes,
      name: organization.name,
      onlineRunners: sql<number>`(
        SELECT count(*)::int FROM ${runners}
        WHERE ${runners.organizationId} = ${organization.id}
          AND ${runners.revokedAt} IS NULL
          AND ${runners.status} = 'ONLINE'
          AND ${runners.lastHeartbeatAt} >= now() - interval '60 seconds'
      )`,
      projectCount: sql<number>`(
        SELECT count(*)::int FROM ${projects}
        WHERE ${projects.organizationId} = ${organization.id}
      )`,
      slug: organization.slug,
    })
    .from(organization)
    .leftJoin(
      organizationLimits,
      eq(organizationLimits.organizationId, organization.id),
    )
    .orderBy(asc(organization.createdAt));

  return rows.map((row) => ({
    activeJobs: Number(row.activeJobs ?? 0),
    createdAt: row.createdAt,
    id: row.id,
    limits: {
      allowGlobalFleet: row.allowGlobalFleet ?? DEFAULT_LIMITS.allowGlobalFleet,
      maxArtifactBytes: row.maxArtifactBytes ?? DEFAULT_LIMITS.maxArtifactBytes,
      maxCacheBytes: row.maxCacheBytes ?? DEFAULT_LIMITS.maxCacheBytes,
      maxConcurrentJobs:
        row.maxConcurrentJobs ?? DEFAULT_LIMITS.maxConcurrentJobs,
      maxJobTimeoutSeconds:
        row.maxJobTimeoutSeconds ?? DEFAULT_LIMITS.maxJobTimeoutSeconds,
      maxLogBytes: row.maxLogBytes ?? DEFAULT_LIMITS.maxLogBytes,
    },
    name: row.name,
    onlineRunners: Number(row.onlineRunners ?? 0),
    projectCount: Number(row.projectCount ?? 0),
    slug: row.slug,
  }));
};

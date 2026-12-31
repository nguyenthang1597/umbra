import { organization, organizationLimits } from "@libs/database/schema";
import { eq, sql } from "drizzle-orm";

import type { Database } from "./transitions";

export interface OrganizationLimitsPatch {
  allowGlobalFleet?: boolean;
  maxConcurrentJobs?: number;
  maxJobTimeoutSeconds?: number;
  maxArtifactBytes?: number;
  maxLogBytes?: number;
}

const limitColumns = {
  allowGlobalFleet: organizationLimits.allowGlobalFleet,
  maxArtifactBytes: organizationLimits.maxArtifactBytes,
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

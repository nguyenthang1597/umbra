import {
  jobs,
  organizationLimits,
  pipelines,
  projects,
  workspaceCaches,
} from "@libs/database/schema";
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import { type Database, holdsLease, type Lease } from "./transitions";

export const DEFAULT_MAX_WORKSPACE_CACHE_BYTES = 512 * 1024 * 1024;
export const DEFAULT_ORG_MAX_CACHE_BYTES = 5_368_709_120;
const MAX_CACHE_KEY_LEN = 256;

export interface WorkspaceCacheScopeInput {
  defaultBranch: string;
  pullRequestNumber: number | null;
  ref: string;
  trust: "trusted" | "untrusted";
}

export interface WorkspaceCacheScopes {
  readScopes: string[];
  writeScope: string;
}

/**
 * Computes trust-isolated cache read/write scopes matching SPEC §2.6:
 * - Trusted branches read [own branch, default branch] and write own branch.
 * - Untrusted PRs read [own PR, default branch (read-only)] and write ONLY own PR.
 */
export const buildWorkspaceCacheScopes = ({
  defaultBranch,
  pullRequestNumber,
  ref,
  trust,
}: WorkspaceCacheScopeInput): WorkspaceCacheScopes => {
  const defaultScope = `branch:refs/heads/${defaultBranch}`;
  if (trust === "untrusted") {
    const prScope = `pr:${pullRequestNumber ?? "unknown"}`;
    return {
      readScopes: [prScope, defaultScope],
      writeScope: prScope,
    };
  }
  const branchScope = `branch:${ref}`;
  return {
    readScopes:
      branchScope === defaultScope
        ? [branchScope]
        : [branchScope, defaultScope],
    writeScope: branchScope,
  };
};

const validateCacheKey = (key: string): string | null => {
  if (!key || key.length > MAX_CACHE_KEY_LEN || /[\r\n]/.test(key)) {
    return "Cache key must be 1..256 single-line characters";
  }
  return null;
};

const escapeLikePrefix = (prefix: string) =>
  prefix.replaceAll(/[\\%_]/g, (ch) => `\\${ch}`);

const loadLeaseCacheContext = async (db: Database, lease: Lease) => {
  const [row] = await db
    .select({
      defaultBranch: projects.defaultBranch,
      organizationId: jobs.organizationId,
      projectId: pipelines.projectId,
      pullRequestNumber: pipelines.pullRequestNumber,
      ref: pipelines.ref,
      trust: pipelines.trust,
    })
    .from(jobs)
    .innerJoin(pipelines, eq(pipelines.id, jobs.pipelineId))
    .innerJoin(projects, eq(projects.id, pipelines.projectId))
    .where(holdsLease(lease));
  return row ?? null;
};

export type ResolveCacheResult =
  | {
      ok: true;
      hit: true;
      exactMatch: boolean;
      matchedKey: string;
      objectKey: string;
      sizeBytes: number;
    }
  | { ok: true; hit: false }
  | { ok: false; reason: "invalid_key" | "stale_lease"; error: string };

const findExactCache = async (
  db: Database,
  organizationId: string,
  projectId: string,
  scopes: string[],
  key: string,
) => {
  for (const scope of scopes) {
    const [match] = await db
      .select()
      .from(workspaceCaches)
      .where(
        and(
          eq(workspaceCaches.organizationId, organizationId),
          eq(workspaceCaches.projectId, projectId),
          eq(workspaceCaches.scope, scope),
          eq(workspaceCaches.cacheKey, key),
          isNotNull(workspaceCaches.committedAt),
        ),
      )
      .limit(1);
    if (match) {
      return match;
    }
  }
  return null;
};

const findPrefixCache = async (
  db: Database,
  organizationId: string,
  projectId: string,
  scopes: string[],
  restoreKeys: string[],
) => {
  for (const prefix of restoreKeys) {
    if (!prefix || prefix.length > MAX_CACHE_KEY_LEN) {
      continue;
    }
    const pattern = `${escapeLikePrefix(prefix)}%`;
    for (const scope of scopes) {
      const [match] = await db
        .select()
        .from(workspaceCaches)
        .where(
          and(
            eq(workspaceCaches.organizationId, organizationId),
            eq(workspaceCaches.projectId, projectId),
            eq(workspaceCaches.scope, scope),
            isNotNull(workspaceCaches.committedAt),
            sql`${workspaceCaches.cacheKey} LIKE ${pattern} ESCAPE '\\'`,
          ),
        )
        .orderBy(desc(workspaceCaches.lastAccessedAt))
        .limit(1);
      if (match) {
        return match;
      }
    }
  }
  return null;
};

/** Resolves a cache key (exact match first, then restore_keys prefixes) for a leased job. */
export const resolveWorkspaceCache = async (
  db: Database,
  lease: Lease,
  input: { key: string; restoreKeys?: string[] },
): Promise<ResolveCacheResult> => {
  const keyError = validateCacheKey(input.key);
  if (keyError) {
    return { error: keyError, ok: false, reason: "invalid_key" };
  }
  const ctx = await loadLeaseCacheContext(db, lease);
  if (!ctx) {
    return { error: "Lease is no longer valid", ok: false, reason: "stale_lease" };
  }

  const { readScopes } = buildWorkspaceCacheScopes(ctx);
  const exact = await findExactCache(
    db,
    ctx.organizationId,
    ctx.projectId,
    readScopes,
    input.key,
  );
  const matched =
    exact ??
    (await findPrefixCache(
      db,
      ctx.organizationId,
      ctx.projectId,
      readScopes,
      input.restoreKeys ?? [],
    ));
  if (!matched) {
    return { hit: false, ok: true };
  }

  await db
    .update(workspaceCaches)
    .set({ lastAccessedAt: sql`now()` })
    .where(eq(workspaceCaches.id, matched.id));

  return {
    exactMatch: Boolean(exact),
    hit: true,
    matchedKey: matched.cacheKey,
    objectKey: matched.objectKey,
    ok: true,
    sizeBytes: matched.sizeBytes,
  };
};

export type CreateCacheUploadResult =
  | {
      ok: true;
      skipAlreadyExists: true;
    }
  | {
      ok: true;
      skipAlreadyExists: false;
      cacheId: string;
      evictedObjectKeys: string[];
      objectKey: string;
    }
  | {
      ok: false;
      reason: "invalid_key" | "invalid_size" | "quota_exceeded" | "stale_lease";
      error: string;
    };

/**
 * Reserves a workspace cache entry for upload in the job's isolated write
 * scope, enforcing both per-entry caps and the organization's aggregate
 * `max_cache_bytes` quota via LRU eviction of oldest committed entries.
 */
export const createWorkspaceCacheUpload = async (
  db: Database,
  lease: Lease,
  input: { key: string; sizeBytes: number; maxEntryBytes?: number },
): Promise<CreateCacheUploadResult> => {
  const keyError = validateCacheKey(input.key);
  if (keyError) {
    return { error: keyError, ok: false, reason: "invalid_key" };
  }
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes <= 0) {
    return {
      error: "Cache size must be a positive integer",
      ok: false,
      reason: "invalid_size",
    };
  }
  const maxBytes = input.maxEntryBytes ?? DEFAULT_MAX_WORKSPACE_CACHE_BYTES;
  if (input.sizeBytes > maxBytes) {
    return {
      error: `Cache entry exceeds maximum size (${maxBytes} bytes)`,
      ok: false,
      reason: "quota_exceeded",
    };
  }

  const ctx = await loadLeaseCacheContext(db, lease);
  if (!ctx) {
    return { error: "Lease is no longer valid", ok: false, reason: "stale_lease" };
  }

  const { writeScope } = buildWorkspaceCacheScopes(ctx);

  return db.transaction(async (tx) => {
    await tx
      .insert(organizationLimits)
      .values({ organizationId: ctx.organizationId })
      .onConflictDoNothing();
    const [orgLimit] = await tx
      .select({ maxCacheBytes: organizationLimits.maxCacheBytes })
      .from(organizationLimits)
      .where(eq(organizationLimits.organizationId, ctx.organizationId))
      .for("update");
    const maxOrgBytes = orgLimit?.maxCacheBytes ?? DEFAULT_ORG_MAX_CACHE_BYTES;
    if (input.sizeBytes > maxOrgBytes) {
      return {
        error: `Cache entry exceeds organization aggregate cache quota (${maxOrgBytes} bytes)`,
        ok: false,
        reason: "quota_exceeded",
      };
    }

    const [existing] = await tx
      .select({
        committedAt: workspaceCaches.committedAt,
        id: workspaceCaches.id,
        objectKey: workspaceCaches.objectKey,
        sizeBytes: workspaceCaches.sizeBytes,
      })
      .from(workspaceCaches)
      .where(
        and(
          eq(workspaceCaches.projectId, ctx.projectId),
          eq(workspaceCaches.scope, writeScope),
          eq(workspaceCaches.cacheKey, input.key),
        ),
      );
    if (existing?.committedAt) {
      return { ok: true, skipAlreadyExists: true };
    }

    const [usage] = await tx
      .select({
        totalBytes: sql<number>`coalesce(sum(${workspaceCaches.sizeBytes}), 0)::bigint`,
      })
      .from(workspaceCaches)
      .where(eq(workspaceCaches.organizationId, ctx.organizationId));
    const currentBytes =
      Number(usage?.totalBytes ?? 0) - Number(existing?.sizeBytes ?? 0);
    const overflow = currentBytes + input.sizeBytes - maxOrgBytes;

    const evictIds: string[] = [];
    const evictedObjectKeys: string[] = [];
    if (overflow > 0) {
      const candidates = await tx
        .select({
          id: workspaceCaches.id,
          objectKey: workspaceCaches.objectKey,
          sizeBytes: workspaceCaches.sizeBytes,
        })
        .from(workspaceCaches)
        .where(
          and(
            eq(workspaceCaches.organizationId, ctx.organizationId),
            isNotNull(workspaceCaches.committedAt),
          ),
        )
        .orderBy(
          asc(workspaceCaches.lastAccessedAt),
          asc(workspaceCaches.createdAt),
        );

      let freed = 0;
      for (const candidate of candidates) {
        if (freed >= overflow) {
          break;
        }
        evictIds.push(candidate.id);
        evictedObjectKeys.push(candidate.objectKey);
        freed += Number(candidate.sizeBytes);
      }
      if (freed < overflow) {
        return {
          error: `Organization aggregate cache quota exceeded (${maxOrgBytes} bytes)`,
          ok: false,
          reason: "quota_exceeded",
        };
      }
    }

    if (existing) {
      await tx
        .delete(workspaceCaches)
        .where(
          and(
            eq(workspaceCaches.id, existing.id),
            isNull(workspaceCaches.committedAt),
          ),
        );
      evictedObjectKeys.push(existing.objectKey);
    }
    if (evictIds.length > 0) {
      await tx
        .delete(workspaceCaches)
        .where(
          and(
            eq(workspaceCaches.organizationId, ctx.organizationId),
            inArray(workspaceCaches.id, evictIds),
          ),
        );
    }

    const id = Bun.randomUUIDv7();
    const objectKey = `${ctx.organizationId}/${ctx.projectId}/caches/${id}.tar.gz`;
    await tx.insert(workspaceCaches).values({
      cacheKey: input.key,
      id,
      objectKey,
      organizationId: ctx.organizationId,
      projectId: ctx.projectId,
      scope: writeScope,
      sizeBytes: input.sizeBytes,
    });

    return {
      cacheId: id,
      evictedObjectKeys,
      objectKey,
      ok: true,
      skipAlreadyExists: false,
    };
  });
};

/** Marks a previously reserved cache upload as committed and readable. */
export const commitWorkspaceCacheUpload = async (
  db: Database,
  lease: Lease,
  input: { cacheId: string; sizeBytes?: number },
): Promise<boolean> => {
  const ctx = await loadLeaseCacheContext(db, lease);
  if (!ctx) {
    return false;
  }
  const [updated] = await db
    .update(workspaceCaches)
    .set({
      committedAt: sql`now()`,
      lastAccessedAt: sql`now()`,
      ...(input.sizeBytes && input.sizeBytes > 0
        ? { sizeBytes: input.sizeBytes }
        : {}),
    })
    .where(
      and(
        eq(workspaceCaches.id, input.cacheId),
        eq(workspaceCaches.organizationId, ctx.organizationId),
        eq(workspaceCaches.projectId, ctx.projectId),
      ),
    )
    .returning({ id: workspaceCaches.id });
  return Boolean(updated);
};

/** Lists committed workspace caches for a project ordered by most recently used. */
export const listProjectCaches = (
  db: Database,
  input: { organizationId: string; projectId: string },
) =>
  db
    .select({
      cacheKey: workspaceCaches.cacheKey,
      createdAt: workspaceCaches.createdAt,
      id: workspaceCaches.id,
      lastAccessedAt: workspaceCaches.lastAccessedAt,
      scope: workspaceCaches.scope,
      sizeBytes: workspaceCaches.sizeBytes,
    })
    .from(workspaceCaches)
    .where(
      and(
        eq(workspaceCaches.organizationId, input.organizationId),
        eq(workspaceCaches.projectId, input.projectId),
        isNotNull(workspaceCaches.committedAt),
      ),
    )
    .orderBy(desc(workspaceCaches.lastAccessedAt))
    .limit(200);

/** Deletes a project cache row and returns its S3 objectKey if found. */
export const deleteProjectCache = async (
  db: Database,
  input: { cacheId: string; organizationId: string; projectId: string },
): Promise<string | null> => {
  const [deleted] = await db
    .delete(workspaceCaches)
    .where(
      and(
        eq(workspaceCaches.id, input.cacheId),
        eq(workspaceCaches.organizationId, input.organizationId),
        eq(workspaceCaches.projectId, input.projectId),
      ),
    )
    .returning({ objectKey: workspaceCaches.objectKey });
  return deleted?.objectKey ?? null;
};

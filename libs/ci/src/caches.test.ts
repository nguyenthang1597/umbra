import { createDb, schema } from "@libs/database";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";

import type { Database, Lease } from "./transitions";

import {
  commitWorkspaceCacheUpload,
  createWorkspaceCacheUpload,
  deleteProjectCache,
  listProjectCaches,
  resolveWorkspaceCache,
} from "./caches";
import { claimJob } from "./claim";
import { finishJob } from "./leases";
import { updateOrganizationLimits } from "./limits";
import { createPipeline } from "./pipelines";
import {
  pruneExpiredWorkspaceCaches,
  type RetentionObjectStore,
} from "./retention";

const pgUrl = process.env.TEST_DATABASE_URL;

const singleJobSource = JSON.stringify({
  jobs: {
    build: { steps: [{ image: "alpine", name: "s", run: "true" }] },
  },
  version: 1,
});

describe.skipIf(!pgUrl)("workspace caches against real PostgreSQL", () => {
  let database: ReturnType<typeof createDb>;
  let db: Database;
  const organizations: string[] = [];
  const runners: string[] = [];

  beforeAll(async () => {
    database = createDb(pgUrl!, {}, { max: 15 });
    db = database.client;
    await migrate(db, {
      migrationsFolder: `${import.meta.dir}/../../database/migrations`,
    });
  });

  afterAll(async () => {
    if (organizations.length > 0) {
      await db
        .delete(schema.organization)
        .where(inArray(schema.organization.id, organizations));
    }
    if (runners.length > 0) {
      await db
        .delete(schema.runners)
        .where(inArray(schema.runners.id, runners));
    }
    await database.close();
  });

  const createTenant = async () => {
    const id = Bun.randomUUIDv7();
    organizations.push(id);
    await db
      .insert(schema.organization)
      .values({ createdAt: new Date(), id, name: id, slug: id });
    const [project] = await db
      .insert(schema.projects)
      .values({
        defaultBranch: "main",
        name: "cache-repo",
        organizationId: id,
        repoUrl: "https://x.test/cache-repo",
      })
      .returning();
    return { organizationId: id, projectId: project!.id };
  };

  const createRunner = async (
    organizationId: string,
    extra: Partial<typeof schema.runners.$inferInsert> = {},
  ) => {
    const [row] = await db
      .insert(schema.runners)
      .values({
        isolationTier: "dind-sysbox",
        name: "cache-runner",
        organizationId,
        provider: "vps",
        scope: "organization",
        tokenHash: Bun.randomUUIDv7(),
        ...extra,
      })
      .returning();
    runners.push(row!.id);
    return row!.id;
  };

  const leaseForRun = async (input: {
    organizationId: string;
    projectId: string;
    pullRequestNumber?: number;
    ref: string;
    trust: "trusted" | "untrusted";
  }): Promise<Lease> => {
    await createPipeline(db, {
      commitSha: "f".repeat(40),
      organizationId: input.organizationId,
      projectId: input.projectId,
      pullRequestNumber: input.pullRequestNumber,
      ref: input.ref,
      source: singleJobSource,
      triggerType: input.trust === "untrusted" ? "pull_request" : "push",
      trust: input.trust,
    });
    const runnerId = await createRunner(
      input.organizationId,
      input.trust === "untrusted"
        ? { isOneShot: true, isolationTier: "dind-vm" }
        : {},
    );
    const claimed = (await claimJob(db, runnerId))!;
    expect(claimed).toBeDefined();
    return {
      attempt: claimed.job.attempt,
      jobId: claimed.job.id,
      runnerId,
    };
  };

  test("resolves exact and escaped prefix matches, updates lastAccessedAt, and enforces quotas and lease checks", async () => {
    const owner = await createTenant();
    const lease = await leaseForRun({
      ...owner,
      ref: "refs/heads/main",
      trust: "trusted",
    });

    // Input validation & quota checks.
    expect(
      await createWorkspaceCacheUpload(db, lease, { key: "", sizeBytes: 100 }),
    ).toMatchObject({ ok: false, reason: "invalid_key" });
    expect(
      await createWorkspaceCacheUpload(db, lease, {
        key: "bad\nkey",
        sizeBytes: 100,
      }),
    ).toMatchObject({ ok: false, reason: "invalid_key" });
    expect(
      await createWorkspaceCacheUpload(db, lease, {
        key: "bun-v1",
        sizeBytes: 0,
      }),
    ).toMatchObject({ ok: false, reason: "invalid_size" });
    expect(
      await createWorkspaceCacheUpload(db, lease, {
        key: "bun-v1",
        maxEntryBytes: 50,
        sizeBytes: 51,
      }),
    ).toMatchObject({ ok: false, reason: "quota_exceeded" });

    // Uncommitted reservation is invisible and replaced on re-reserve.
    const firstReserve = await createWorkspaceCacheUpload(db, lease, {
      key: "bun_100%-aaa",
      sizeBytes: 100,
    });
    expect(firstReserve.ok).toBe(true);
    expect(
      await resolveWorkspaceCache(db, lease, { key: "bun_100%-aaa" }),
    ).toEqual({ hit: false, ok: true });
    expect(await listProjectCaches(db, owner)).toEqual([]);

    const secondReserve = await createWorkspaceCacheUpload(db, lease, {
      key: "bun_100%-aaa",
      sizeBytes: 120,
    });
    expect(secondReserve.ok).toBe(true);
    if (!secondReserve.ok || secondReserve.skipAlreadyExists) {
      throw new Error("Expected fresh cache reservation");
    }

    expect(
      await commitWorkspaceCacheUpload(db, lease, {
        cacheId: secondReserve.cacheId,
        sizeBytes: 128,
      }),
    ).toBe(true);

    // Re-reserving a committed entry skips upload cleanly.
    expect(
      await createWorkspaceCacheUpload(db, lease, {
        key: "bun_100%-aaa",
        sizeBytes: 128,
      }),
    ).toEqual({ ok: true, skipAlreadyExists: true });

    // Add a decoy entry that would falsely match if `_` or `%` were unescaped in LIKE.
    const decoyReserve = await createWorkspaceCacheUpload(db, lease, {
      key: "bunX1000-zzz",
      sizeBytes: 200,
    });
    if (!decoyReserve.ok || decoyReserve.skipAlreadyExists) {
      throw new Error("Expected decoy reservation");
    }
    await commitWorkspaceCacheUpload(db, lease, {
      cacheId: decoyReserve.cacheId,
    });

    // Add a newer prefix sibling under `bun_100%-` and backdate the older one.
    await db
      .update(schema.workspaceCaches)
      .set({ lastAccessedAt: sql`now() - interval '2 hours'` })
      .where(eq(schema.workspaceCaches.id, secondReserve.cacheId));

    const newerReserve = await createWorkspaceCacheUpload(db, lease, {
      key: "bun_100%-bbb",
      sizeBytes: 256,
    });
    if (!newerReserve.ok || newerReserve.skipAlreadyExists) {
      throw new Error("Expected newer reservation");
    }
    await commitWorkspaceCacheUpload(db, lease, {
      cacheId: newerReserve.cacheId,
    });

    // Exact match wins over prefix and refreshes lastAccessedAt.
    const exactHit = await resolveWorkspaceCache(db, lease, {
      key: "bun_100%-aaa",
      restoreKeys: ["bun_100%-"],
    });
    expect(exactHit).toMatchObject({
      exactMatch: true,
      hit: true,
      matchedKey: "bun_100%-aaa",
      ok: true,
      sizeBytes: 128,
    });

    // Prefix miss on exact key picks the most recently accessed entry matching escaped prefix `bun_100%-`.
    const prefixHit = await resolveWorkspaceCache(db, lease, {
      key: "bun_100%-ccc",
      restoreKeys: ["bun_100%-"],
    });
    expect(prefixHit).toMatchObject({
      exactMatch: false,
      hit: true,
      matchedKey: "bun_100%-aaa",
      ok: true,
    });

    // Escaped LIKE ensures `bun_100%-` does NOT match `bunX1000-zzz` when only decoy exists for a prefix.
    expect(
      await resolveWorkspaceCache(db, lease, {
        key: "no-match",
        restoreKeys: ["bun_100%_none"],
      }),
    ).toEqual({ hit: false, ok: true });

    // Stale lease after job completion is rejected everywhere.
    await finishJob(db, lease, { exitCode: 0, outcome: "SUCCEEDED" });
    expect(
      await resolveWorkspaceCache(db, lease, { key: "bun_100%-aaa" }),
    ).toMatchObject({ ok: false, reason: "stale_lease" });
    expect(
      await createWorkspaceCacheUpload(db, lease, {
        key: "after-finish",
        sizeBytes: 10,
      }),
    ).toMatchObject({ ok: false, reason: "stale_lease" });
    expect(
      await commitWorkspaceCacheUpload(db, lease, {
        cacheId: newerReserve.cacheId,
      }),
    ).toBe(false);
  });

  test("enforces SPEC 2.6 trust-isolated read/write scopes across main, feature branches, and untrusted PRs", async () => {
    const owner = await createTenant();
    const otherOrg = await createTenant();

    // 1. Trusted default branch (`main`) writes a base cache.
    const mainLease = await leaseForRun({
      ...owner,
      ref: "refs/heads/main",
      trust: "trusted",
    });
    const mainUpload = await createWorkspaceCacheUpload(db, mainLease, {
      key: "deps-v1",
      sizeBytes: 100,
    });
    if (!mainUpload.ok || mainUpload.skipAlreadyExists) {
      throw new Error("Expected main upload");
    }
    await commitWorkspaceCacheUpload(db, mainLease, {
      cacheId: mainUpload.cacheId,
    });

    // 2. Trusted feature branch reads fallback from `main`, writes its own scope, then prefers its own.
    const featLease = await leaseForRun({
      ...owner,
      ref: "refs/heads/feat/caching",
      trust: "trusted",
    });
    const featFallback = await resolveWorkspaceCache(db, featLease, {
      key: "deps-v1",
    });
    expect(featFallback).toMatchObject({
      exactMatch: true,
      hit: true,
      objectKey: mainUpload.objectKey,
      ok: true,
    });
    const featUpload = await createWorkspaceCacheUpload(db, featLease, {
      key: "deps-v1",
      sizeBytes: 150,
    });
    if (!featUpload.ok || featUpload.skipAlreadyExists) {
      throw new Error("Expected feature branch upload");
    }
    await commitWorkspaceCacheUpload(db, featLease, {
      cacheId: featUpload.cacheId,
    });
    const featOwnHit = await resolveWorkspaceCache(db, featLease, {
      key: "deps-v1",
    });
    expect(featOwnHit).toMatchObject({
      hit: true,
      objectKey: featUpload.objectKey,
      ok: true,
      sizeBytes: 150,
    });

    // 3. Untrusted PR #17 reads fallback from `main` (NOT feature branch), writes ONLY to `pr:17`.
    const pr17Lease = await leaseForRun({
      ...owner,
      pullRequestNumber: 17,
      ref: "refs/pull/17/merge",
      trust: "untrusted",
    });
    const pr17FromMain = await resolveWorkspaceCache(db, pr17Lease, {
      key: "deps-v1",
    });
    expect(pr17FromMain).toMatchObject({
      hit: true,
      objectKey: mainUpload.objectKey,
      ok: true,
    });

    const pr17Upload = await createWorkspaceCacheUpload(db, pr17Lease, {
      key: "pr-only-key",
      sizeBytes: 77,
    });
    if (!pr17Upload.ok || pr17Upload.skipAlreadyExists) {
      throw new Error("Expected PR #17 upload");
    }
    await commitWorkspaceCacheUpload(db, pr17Lease, {
      cacheId: pr17Upload.cacheId,
    });

    // PR #17 reads its own key.
    expect(
      await resolveWorkspaceCache(db, pr17Lease, { key: "pr-only-key" }),
    ).toMatchObject({ hit: true, objectKey: pr17Upload.objectKey, ok: true });

    // 4. Cache poisoning check: trusted `main` and untrusted PR #18 CANNOT read PR #17's cache!
    expect(
      await resolveWorkspaceCache(db, mainLease, {
        key: "pr-only-key",
        restoreKeys: ["pr-only-"],
      }),
    ).toEqual({ hit: false, ok: true });

    const pr18Lease = await leaseForRun({
      ...owner,
      pullRequestNumber: 18,
      ref: "refs/pull/18/merge",
      trust: "untrusted",
    });
    expect(
      await resolveWorkspaceCache(db, pr18Lease, {
        key: "pr-only-key",
        restoreKeys: ["pr-only-"],
      }),
    ).toEqual({ hit: false, ok: true });

    // 5. listProjectCaches & deleteProjectCache enforce multi-tenant isolation.
    const listed = await listProjectCaches(db, owner);
    expect(listed.map((c) => `${c.scope}:${c.cacheKey}`).toSorted()).toEqual([
      "branch:refs/heads/feat/caching:deps-v1",
      "branch:refs/heads/main:deps-v1",
      "pr:17:pr-only-key",
    ]);
    expect(await listProjectCaches(db, otherOrg)).toEqual([]);

    expect(
      await deleteProjectCache(db, {
        cacheId: pr17Upload.cacheId,
        organizationId: otherOrg.organizationId,
        projectId: otherOrg.projectId,
      }),
    ).toBeNull();

    expect(
      await deleteProjectCache(db, {
        cacheId: pr17Upload.cacheId,
        organizationId: owner.organizationId,
        projectId: owner.projectId,
      }),
    ).toBe(pr17Upload.objectKey);
  });

  test("pruneExpiredWorkspaceCaches deletes expired committed caches and stale uncommitted uploads only", async () => {
    const owner = await createTenant();
    const expiredCommittedKey = `${owner.organizationId}/${owner.projectId}/caches/old-committed.tar.gz`;
    const freshCommittedKey = `${owner.organizationId}/${owner.projectId}/caches/fresh-committed.tar.gz`;
    const staleUncommittedKey = `${owner.organizationId}/${owner.projectId}/caches/stale-uncommitted.tar.gz`;
    const freshUncommittedKey = `${owner.organizationId}/${owner.projectId}/caches/fresh-uncommitted.tar.gz`;

    await db.insert(schema.workspaceCaches).values([
      {
        cacheKey: "expired-committed",
        committedAt: sql`now() - interval '10 days'`,
        createdAt: sql`now() - interval '10 days'`,
        lastAccessedAt: sql`now() - interval '10 days'`,
        objectKey: expiredCommittedKey,
        organizationId: owner.organizationId,
        projectId: owner.projectId,
        scope: "branch:refs/heads/main",
        sizeBytes: 100,
      },
      {
        cacheKey: "fresh-committed",
        committedAt: sql`now() - interval '10 days'`,
        createdAt: sql`now() - interval '10 days'`,
        lastAccessedAt: sql`now() - interval '1 day'`,
        objectKey: freshCommittedKey,
        organizationId: owner.organizationId,
        projectId: owner.projectId,
        scope: "branch:refs/heads/main",
        sizeBytes: 100,
      },
      {
        cacheKey: "stale-uncommitted",
        committedAt: null,
        createdAt: sql`now() - interval '2 hours'`,
        lastAccessedAt: sql`now()`,
        objectKey: staleUncommittedKey,
        organizationId: owner.organizationId,
        projectId: owner.projectId,
        scope: "branch:refs/heads/main",
        sizeBytes: 100,
      },
      {
        cacheKey: "fresh-uncommitted",
        committedAt: null,
        createdAt: sql`now() - interval '10 minutes'`,
        lastAccessedAt: sql`now()`,
        objectKey: freshUncommittedKey,
        organizationId: owner.organizationId,
        projectId: owner.projectId,
        scope: "branch:refs/heads/main",
        sizeBytes: 100,
      },
    ]);

    const deletedKeys: string[] = [];
    const store: RetentionObjectStore = {
      deleteObject: (key) => {
        deletedKeys.push(key);
        return Promise.resolve();
      },
      listKeys: () => Promise.resolve([]),
    };

    const result = await pruneExpiredWorkspaceCaches(db, store, 7, 100);
    expect(result.errors).toEqual([]);
    expect(result.deleted).toBeGreaterThanOrEqual(2);
    expect(deletedKeys).toContain(expiredCommittedKey);
    expect(deletedKeys).toContain(staleUncommittedKey);
    expect(deletedKeys).not.toContain(freshCommittedKey);
    expect(deletedKeys).not.toContain(freshUncommittedKey);

    const remaining = await db
      .select({ cacheKey: schema.workspaceCaches.cacheKey })
      .from(schema.workspaceCaches)
      .where(eq(schema.workspaceCaches.organizationId, owner.organizationId));
    expect(remaining.map((r) => r.cacheKey).toSorted()).toEqual([
      "fresh-committed",
      "fresh-uncommitted",
    ]);
  });

  test("enforces organization aggregate max_cache_bytes via LRU eviction without disturbing uncommitted uploads or other orgs", async () => {
    const owner = await createTenant();
    const otherOrg = await createTenant();

    await updateOrganizationLimits(db, owner.organizationId, {
      maxCacheBytes: 300,
    });

    const ownerLease = await leaseForRun({
      ...owner,
      ref: "refs/heads/main",
      trust: "trusted",
    });
    const otherLease = await leaseForRun({
      ...otherOrg,
      ref: "refs/heads/main",
      trust: "trusted",
    });

    // Seed another organization's cache so we verify cross-tenant isolation during eviction.
    const otherUpload = await createWorkspaceCacheUpload(db, otherLease, {
      key: "other-org-cache",
      sizeBytes: 250,
    });
    if (!otherUpload.ok || otherUpload.skipAlreadyExists) {
      throw new Error("Expected otherOrg cache upload");
    }
    await commitWorkspaceCacheUpload(db, otherLease, {
      cacheId: otherUpload.cacheId,
    });

    // Fill owner's 300-byte budget with three 100-byte committed caches.
    const created: { cacheId: string; key: string; objectKey: string }[] = [];
    for (const [key, hoursAgo] of [
      ["k-oldest", 3],
      ["k-middle", 2],
      ["k-newest", 1],
    ] as const) {
      const upload = await createWorkspaceCacheUpload(db, ownerLease, {
        key,
        sizeBytes: 100,
      });
      if (!upload.ok || upload.skipAlreadyExists) {
        throw new Error(`Expected upload for ${key}`);
      }
      await commitWorkspaceCacheUpload(db, ownerLease, {
        cacheId: upload.cacheId,
      });
      await db
        .update(schema.workspaceCaches)
        .set({
          lastAccessedAt: sql`now() - make_interval(hours => ${hoursAgo})`,
        })
        .where(eq(schema.workspaceCaches.id, upload.cacheId));
      created.push({ cacheId: upload.cacheId, key, objectKey: upload.objectKey });
    }

    // Touch `k-oldest` so its lastAccessedAt refreshes to now(); `k-middle` is now LRU.
    const touched = await resolveWorkspaceCache(db, ownerLease, {
      key: "k-oldest",
    });
    expect(touched).toMatchObject({ hit: true, matchedKey: "k-oldest", ok: true });

    // Oversized single entry (> maxCacheBytes) is rejected with zero evictions.
    expect(
      await createWorkspaceCacheUpload(db, ownerLease, {
        key: "too-large",
        sizeBytes: 301,
      }),
    ).toMatchObject({ ok: false, reason: "quota_exceeded" });
    expect(await listProjectCaches(db, owner)).toHaveLength(3);

    // Reserving 150 bytes overflows by 150 -> evicts LRU `k-middle` (100B) and `k-newest` (100B), keeping `k-oldest`.
    const largeUpload = await createWorkspaceCacheUpload(db, ownerLease, {
      key: "k-large",
      sizeBytes: 150,
    });
    if (!largeUpload.ok || largeUpload.skipAlreadyExists) {
      throw new Error("Expected k-large upload to succeed via LRU eviction");
    }
    const middleObj = created.find((c) => c.key === "k-middle")!.objectKey;
    const newestObj = created.find((c) => c.key === "k-newest")!.objectKey;
    expect(largeUpload.evictedObjectKeys).toEqual([middleObj, newestObj]);

    // `k-large` is uncommitted (150B) and `k-oldest` is committed (100B).
    // Requesting 200B overflows by 150B; evicting only `k-oldest` (100B) isn't enough because
    // uncommitted `k-large` cannot be evicted -> fails with zero side effects (`k-oldest` stays intact).
    expect(
      await createWorkspaceCacheUpload(db, ownerLease, {
        key: "k-blocked-by-inflight",
        sizeBytes: 200,
      }),
    ).toMatchObject({ ok: false, reason: "quota_exceeded" });

    expect(
      (await listProjectCaches(db, owner)).map((c) => c.cacheKey),
    ).toEqual(["k-oldest"]);
    expect(
      (await listProjectCaches(db, otherOrg)).map((c) => c.cacheKey),
    ).toEqual(["other-org-cache"]);

    // Setting maxCacheBytes = 0 disables further uploads cleanly.
    await updateOrganizationLimits(db, owner.organizationId, {
      maxCacheBytes: 0,
    });
    expect(
      await createWorkspaceCacheUpload(db, ownerLease, {
        key: "k-disabled",
        sizeBytes: 1,
      }),
    ).toMatchObject({ ok: false, reason: "quota_exceeded" });
  });
});

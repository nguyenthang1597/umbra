import { createDb, schema } from "@libs/database";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";

import type { Database } from "./transitions";

import { collectDatabaseMetrics } from "./metrics";
import { createPipeline } from "./pipelines";
import {
  parseRetentionConfig,
  type RetentionObjectStore,
  runRetentionPass,
} from "./retention";
import { listRunners, sweepStaleRunners } from "./runners";

describe("parseRetentionConfig", () => {
  test("provides defaults and validates positive integers", () => {
    const defaults = parseRetentionConfig({});
    expect(defaults).toEqual({
      artifactsDays: 14,
      auditLogsDays: 90,
      batchSize: 100,
      cachesDays: 7,
      intervalSeconds: 3600,
      logsDays: 30,
      notificationDeliveriesDays: 30,
      webhookDeliveriesDays: 7,
    });

    const custom = parseRetentionConfig({
      RETENTION_ARTIFACTS_DAYS: "3",
      RETENTION_BATCH_SIZE: "50",
      RETENTION_CACHES_DAYS: "2",
      RETENTION_INTERVAL_SECONDS: "60",
      RETENTION_LOGS_DAYS: "7",
      RETENTION_WEBHOOK_DELIVERIES_DAYS: "1",
    });
    expect(custom.logsDays).toBe(7);
    expect(custom.artifactsDays).toBe(3);

    expect(() =>
      parseRetentionConfig({ RETENTION_LOGS_DAYS: "0" }),
    ).toThrow();
  });
});

const pgUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!pgUrl)("retention & metrics against real PostgreSQL", () => {
  let database: ReturnType<typeof createDb>;
  let db: Database;
  const organizations: string[] = [];
  const deliveryIds: string[] = [];

  beforeAll(async () => {
    database = createDb(pgUrl!, {}, { max: 10 });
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
    if (deliveryIds.length > 0) {
      await db
        .delete(schema.webhookDeliveries)
        .where(inArray(schema.webhookDeliveries.deliveryId, deliveryIds));
    }
    await database.close();
  });

  test("prunes expired logs, artifacts, webhook deliveries, caches, and reports live DB metrics", async () => {
    const orgId = Bun.randomUUIDv7();
    organizations.push(orgId);
    await db
      .insert(schema.organization)
      .values({ createdAt: new Date(), id: orgId, name: orgId, slug: orgId });
    const [project] = await db
      .insert(schema.projects)
      .values({
        name: "retention-repo",
        organizationId: orgId,
        repoUrl: "https://github.com/umbra/retention",
      })
      .returning();

    const { pipelineId } = await createPipeline(db, {
      commitSha: "b".repeat(40),
      organizationId: orgId,
      projectId: project!.id,
      ref: "refs/heads/main",
      source: JSON.stringify({
        jobs: {
          build: { steps: [{ image: "alpine", name: "s", run: "true" }] },
          keep: { steps: [{ image: "alpine", name: "s", run: "true" }] },
        },
        version: 1,
      }),
      triggerType: "push",
      trust: "trusted",
    });

    const pipelineJobs = await db
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.pipelineId, pipelineId));
    const oldJob = pipelineJobs.find((j) => j.name === "build")!;
    const freshJob = pipelineJobs.find((j) => j.name === "keep")!;

    const oldArchiveKey = `${orgId}/${project!.id}/logs/${oldJob.id}/1/archive.jsonl`;
    const oldChunkKey = `${orgId}/${project!.id}/logs/${oldJob.id}/1/chunks/00000001.jsonl`;
    const freshArchiveKey = `${orgId}/${project!.id}/logs/${freshJob.id}/1/archive.jsonl`;

    await db.insert(schema.jobAttempts).values([
      {
        attempt: 1,
        finishedAt: sql`now() - interval '45 days'`,
        jobId: oldJob.id,
        logUri: oldArchiveKey,
        organizationId: orgId,
      },
      {
        attempt: 1,
        finishedAt: sql`now() - interval '1 day'`,
        jobId: freshJob.id,
        logUri: freshArchiveKey,
        organizationId: orgId,
      },
    ]);

    const oldArtifactKey = `${orgId}/${project!.id}/artifacts/${oldJob.id}/1/old.tar`;
    const freshArtifactKey = `${orgId}/${project!.id}/artifacts/${freshJob.id}/1/fresh.tar`;
    await db.insert(schema.artifacts).values([
      {
        attempt: 1,
        createdAt: sql`now() - interval '20 days'`,
        jobId: oldJob.id,
        name: "old.tar",
        objectKey: oldArtifactKey,
        organizationId: orgId,
        sizeBytes: 128,
      },
      {
        attempt: 1,
        createdAt: sql`now() - interval '1 day'`,
        jobId: freshJob.id,
        name: "fresh.tar",
        objectKey: freshArtifactKey,
        organizationId: orgId,
        sizeBytes: 256,
      },
    ]);

    const oldDelivery = `del-old-${Bun.randomUUIDv7()}`;
    const freshDelivery = `del-fresh-${Bun.randomUUIDv7()}`;
    deliveryIds.push(oldDelivery, freshDelivery);
    await db.insert(schema.webhookDeliveries).values([
      {
        bodyHash: `hash-${oldDelivery}`,
        deliveryId: oldDelivery,
        event: "push",
        receivedAt: sql`now() - interval '10 days'`,
      },
      {
        bodyHash: `hash-${freshDelivery}`,
        deliveryId: freshDelivery,
        event: "push",
        receivedAt: sql`now() - interval '1 hour'`,
      },
    ]);

    const snapshot = await collectDatabaseMetrics(db);
    const queuedEntry = snapshot.jobsByStatus.find((s) => s.status === "QUEUED");
    expect((queuedEntry?.count ?? 0) >= 2).toBe(true);

    const deletedObjects: string[] = [];
    const mockStore: RetentionObjectStore = {
      deleteObject: (key) => {
        deletedObjects.push(key);
        return Promise.resolve();
      },
      listKeys: (prefix) =>
        Promise.resolve(oldChunkKey.startsWith(prefix) ? [oldChunkKey] : []),
    };

    const summary = await runRetentionPass({
      cachePruner: {
        pruneCachesOlderThan: () => Promise.resolve({ deleted: 3, errors: [] }),
      },
      config: parseRetentionConfig({
        RETENTION_ARTIFACTS_DAYS: "14",
        RETENTION_CACHES_DAYS: "7",
        RETENTION_LOGS_DAYS: "30",
        RETENTION_WEBHOOK_DELIVERIES_DAYS: "7",
      }),
      db,
      store: mockStore,
    });

    expect(summary.errors).toEqual([]);
    expect(summary.logs).toBeGreaterThanOrEqual(1);
    expect(summary.artifacts).toBeGreaterThanOrEqual(1);
    expect(summary.webhookDeliveries).toBeGreaterThanOrEqual(1);
    expect(summary.caches).toBe(3);

    expect(deletedObjects).toContain(oldArchiveKey);
    expect(deletedObjects).toContain(oldChunkKey);
    expect(deletedObjects).toContain(oldArtifactKey);
    expect(deletedObjects).not.toContain(freshArchiveKey);
    expect(deletedObjects).not.toContain(freshArtifactKey);

    const attemptsAfter = await db
      .select({
        jobId: schema.jobAttempts.jobId,
        logUri: schema.jobAttempts.logUri,
      })
      .from(schema.jobAttempts)
      .where(eq(schema.jobAttempts.organizationId, orgId));
    expect(attemptsAfter.find((a) => a.jobId === oldJob.id)?.logUri).toBeNull();
    expect(attemptsAfter.find((a) => a.jobId === freshJob.id)?.logUri).toBe(
      freshArchiveKey,
    );

    const artifactsAfter = await db
      .select({ name: schema.artifacts.name })
      .from(schema.artifacts)
      .where(eq(schema.artifacts.organizationId, orgId));
    expect(artifactsAfter).toEqual([{ name: "fresh.tar" }]);

    const deliveriesAfter = await db
      .select({ deliveryId: schema.webhookDeliveries.deliveryId })
      .from(schema.webhookDeliveries)
      .where(
        inArray(schema.webhookDeliveries.deliveryId, [
          oldDelivery,
          freshDelivery,
        ]),
      );
    expect(deliveriesAfter).toEqual([{ deliveryId: freshDelivery }]);
  });

  test("marks stale ONLINE runners OFFLINE in listRunners and sweepStaleRunners", async () => {
    const orgId = Bun.randomUUIDv7();
    organizations.push(orgId);
    await db
      .insert(schema.organization)
      .values({ createdAt: new Date(), id: orgId, name: orgId, slug: orgId });

    const staleId = Bun.randomUUIDv7();
    const freshId = Bun.randomUUIDv7();
    const staleDate = new Date(Date.now() - 180_000);
    const freshDate = new Date();

    await db.insert(schema.runners).values([
      {
        id: staleId,
        isOneShot: false,
        isolationTier: "dind-rootless",
        labels: ["os:linux", "arch:amd64"],
        lastHeartbeatAt: staleDate,
        name: "stale-runner",
        organizationId: orgId,
        provider: "vps",
        scope: "organization",
        status: "ONLINE",
        tokenHash: `stale-${staleId}`,
      },
      {
        id: freshId,
        isOneShot: false,
        isolationTier: "dind-rootless",
        labels: ["os:linux", "arch:amd64"],
        lastHeartbeatAt: freshDate,
        name: "fresh-runner",
        organizationId: orgId,
        provider: "vps",
        scope: "organization",
        status: "ONLINE",
        tokenHash: `fresh-${freshId}`,
      },
    ]);

    const listed = await listRunners(
      db,
      { organizationId: orgId, scope: "organization" },
      60,
    );
    expect(listed.find((r) => r.id === staleId)?.status).toBe("OFFLINE");
    expect(listed.find((r) => r.id === freshId)?.status).toBe("ONLINE");

    const swept = await sweepStaleRunners(db, 60);
    expect(swept).toBeGreaterThanOrEqual(1);

    const stored = await db
      .select({ id: schema.runners.id, status: schema.runners.status })
      .from(schema.runners)
      .where(inArray(schema.runners.id, [staleId, freshId]));
    expect(stored.find((r) => r.id === staleId)?.status).toBe("OFFLINE");
    expect(stored.find((r) => r.id === freshId)?.status).toBe("ONLINE");
  });
});

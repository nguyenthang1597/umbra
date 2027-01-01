import {
  artifacts,
  jobAttempts,
  jobs,
  pipelines,
  webhookDeliveries,
  workspaceCaches,
} from "@libs/database/schema";
import { and, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import z from "zod";

import type { Database } from "./transitions";

import { pruneExpiredAuditLogs } from "./audit";
import { pruneExpiredNotificationDeliveries } from "./notifications";

const SECONDS_PER_DAY = 86_400;

const RetentionEnvSchema = z.object({
  RETENTION_ARTIFACTS_DAYS: z.coerce.number().int().min(1).default(14),
  RETENTION_AUDIT_LOGS_DAYS: z.coerce.number().int().min(1).default(90),
  RETENTION_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
  RETENTION_CACHES_DAYS: z.coerce.number().int().min(1).default(7),
  RETENTION_INTERVAL_SECONDS: z.coerce.number().int().min(10).default(3600),
  RETENTION_LOGS_DAYS: z.coerce.number().int().min(1).default(30),
  RETENTION_NOTIFICATION_DELIVERIES_DAYS: z.coerce
    .number()
    .int()
    .min(1)
    .default(30),
  RETENTION_WEBHOOK_DELIVERIES_DAYS: z.coerce.number().int().min(1).default(7),
});

export interface RetentionConfig {
  artifactsDays: number;
  auditLogsDays: number;
  batchSize: number;
  cachesDays: number;
  intervalSeconds: number;
  logsDays: number;
  notificationDeliveriesDays: number;
  webhookDeliveriesDays: number;
}

/** Parses and validates retention TTLs from environment variables. */
export const parseRetentionConfig = (
  env: Record<string, string | undefined>,
): RetentionConfig => {
  const parsed = RetentionEnvSchema.parse(env);
  return {
    artifactsDays: parsed.RETENTION_ARTIFACTS_DAYS,
    auditLogsDays: parsed.RETENTION_AUDIT_LOGS_DAYS,
    batchSize: parsed.RETENTION_BATCH_SIZE,
    cachesDays: parsed.RETENTION_CACHES_DAYS,
    intervalSeconds: parsed.RETENTION_INTERVAL_SECONDS,
    logsDays: parsed.RETENTION_LOGS_DAYS,
    notificationDeliveriesDays: parsed.RETENTION_NOTIFICATION_DELIVERIES_DAYS,
    webhookDeliveriesDays: parsed.RETENTION_WEBHOOK_DELIVERIES_DAYS,
  };
};

export interface RetentionObjectStore {
  deleteObject: (key: string) => Promise<void>;
  listKeys: (prefix: string) => Promise<string[]>;
}

export interface CachePruner {
  pruneCachesOlderThan: (
    cutoff: Date,
  ) => Promise<{ deleted: number; errors: unknown[] }>;
}

export interface RetentionSummary {
  artifacts: number;
  auditLogs: number;
  caches: number;
  errors: unknown[];
  logs: number;
  notificationDeliveries: number;
  webhookDeliveries: number;
}

/** Deletes expired webhook delivery replay records older than `olderThanDays`. */
export const pruneWebhookDeliveries = async (
  db: Database,
  olderThanDays: number,
  batchSize = 500,
): Promise<number> => {
  const seconds = olderThanDays * SECONDS_PER_DAY;
  const rows = await db.execute<{ delivery_id: string }>(sql`
    WITH expired AS (
      SELECT ${webhookDeliveries.deliveryId}
      FROM ${webhookDeliveries}
      WHERE ${webhookDeliveries.receivedAt} < now() - make_interval(secs => ${seconds})
      LIMIT ${batchSize}
    )
    DELETE FROM ${webhookDeliveries} w
    USING expired e
    WHERE w.delivery_id = e.delivery_id
    RETURNING w.delivery_id
  `);
  return rows.length;
};

/**
 * Deletes expired artifact objects from object storage first, then removes
 * their metadata rows from PostgreSQL.
 */
export const pruneExpiredArtifacts = async (
  db: Database,
  store: RetentionObjectStore,
  olderThanDays: number,
  batchSize = 100,
): Promise<{ deleted: number; errors: unknown[] }> => {
  const seconds = olderThanDays * SECONDS_PER_DAY;
  const expired = await db
    .select({
      id: artifacts.id,
      objectKey: artifacts.objectKey,
    })
    .from(artifacts)
    .where(
      lt(
        artifacts.createdAt,
        sql`now() - make_interval(secs => ${seconds})`,
      ),
    )
    .limit(batchSize);

  let deleted = 0;
  const errors: unknown[] = [];
  for (const row of expired) {
    try {
      await store.deleteObject(row.objectKey);
      await db.delete(artifacts).where(eq(artifacts.id, row.id));
      deleted += 1;
    } catch (error) {
      errors.push(error);
    }
  }
  return { deleted, errors };
};

/**
 * Deletes expired archived log objects (and any residual chunk objects) from
 * object storage, then clears `job_attempts.log_uri`.
 */
export const pruneExpiredLogs = async (
  db: Database,
  store: RetentionObjectStore,
  olderThanDays: number,
  batchSize = 100,
): Promise<{ deleted: number; errors: unknown[] }> => {
  const seconds = olderThanDays * SECONDS_PER_DAY;
  const expired = await db
    .select({
      attempt: jobAttempts.attempt,
      jobId: jobAttempts.jobId,
      logUri: jobAttempts.logUri,
      organizationId: jobAttempts.organizationId,
      projectId: pipelines.projectId,
    })
    .from(jobAttempts)
    .innerJoin(jobs, eq(jobs.id, jobAttempts.jobId))
    .innerJoin(pipelines, eq(pipelines.id, jobs.pipelineId))
    .where(
      and(
        isNotNull(jobAttempts.finishedAt),
        isNotNull(jobAttempts.logUri),
        lt(
          jobAttempts.finishedAt,
          sql`now() - make_interval(secs => ${seconds})`,
        ),
      ),
    )
    .limit(batchSize);

  let deleted = 0;
  const errors: unknown[] = [];
  for (const row of expired) {
    try {
      if (row.logUri) {
        await store.deleteObject(row.logUri);
      }
      const chunkPrefix = `${row.organizationId}/${row.projectId}/logs/${row.jobId}/${row.attempt}/chunks/`;
      const leftoverChunks = await store.listKeys(chunkPrefix);
      for (const chunkKey of leftoverChunks) {
        await store.deleteObject(chunkKey);
      }
      await db
        .update(jobAttempts)
        .set({ logUri: null })
        .where(
          and(
            eq(jobAttempts.jobId, row.jobId),
            eq(jobAttempts.attempt, row.attempt),
          ),
        );
      deleted += 1;
    } catch (error) {
      errors.push(error);
    }
  }
  return { deleted, errors };
};

/**
 * Deletes expired workspace caches (untouched for `olderThanDays`) and stale
 * uncommitted uploads older than 1 hour from object storage and PostgreSQL.
 */
export const pruneExpiredWorkspaceCaches = async (
  db: Database,
  store: RetentionObjectStore,
  olderThanDays: number,
  batchSize = 100,
): Promise<{ deleted: number; errors: unknown[] }> => {
  const seconds = olderThanDays * SECONDS_PER_DAY;
  const expired = await db
    .select({
      id: workspaceCaches.id,
      objectKey: workspaceCaches.objectKey,
    })
    .from(workspaceCaches)
    .where(
      or(
        lt(
          workspaceCaches.lastAccessedAt,
          sql`now() - make_interval(secs => ${seconds})`,
        ),
        and(
          isNull(workspaceCaches.committedAt),
          lt(workspaceCaches.createdAt, sql`now() - interval '1 hour'`),
        ),
      ),
    )
    .limit(batchSize);

  let deleted = 0;
  const errors: unknown[] = [];
  for (const row of expired) {
    try {
      await store.deleteObject(row.objectKey);
      await db.delete(workspaceCaches).where(eq(workspaceCaches.id, row.id));
      deleted += 1;
    } catch (error) {
      errors.push(error);
    }
  }
  return { deleted, errors };
};

/** Runs one retention pass across webhook deliveries, logs, artifacts, and caches. */
export const runRetentionPass = async (deps: {
  cachePruner?: CachePruner;
  config: RetentionConfig;
  db: Database;
  now?: () => Date;
  store?: RetentionObjectStore;
}): Promise<RetentionSummary> => {
  const { cachePruner, config, db, now = () => new Date(), store } = deps;
  const errors: unknown[] = [];

  let webhookCount = 0;
  try {
    webhookCount = await pruneWebhookDeliveries(
      db,
      config.webhookDeliveriesDays,
      config.batchSize,
    );
  } catch (error) {
    errors.push(error);
  }

  let auditLogCount = 0;
  try {
    auditLogCount = await pruneExpiredAuditLogs(
      db,
      config.auditLogsDays,
      config.batchSize,
    );
  } catch (error) {
    errors.push(error);
  }

  let notificationDeliveryCount = 0;
  try {
    notificationDeliveryCount = await pruneExpiredNotificationDeliveries(
      db,
      config.notificationDeliveriesDays,
      config.batchSize,
    );
  } catch (error) {
    errors.push(error);
  }

  let logCount = 0;
  let artifactCount = 0;
  let cacheCount = 0;
  if (store) {
    const logResult = await pruneExpiredLogs(
      db,
      store,
      config.logsDays,
      config.batchSize,
    );
    logCount = logResult.deleted;
    errors.push(...logResult.errors);

    const artifactResult = await pruneExpiredArtifacts(
      db,
      store,
      config.artifactsDays,
      config.batchSize,
    );
    artifactCount = artifactResult.deleted;
    errors.push(...artifactResult.errors);

    const wsCacheResult = await pruneExpiredWorkspaceCaches(
      db,
      store,
      config.cachesDays,
      config.batchSize,
    );
    cacheCount += wsCacheResult.deleted;
    errors.push(...wsCacheResult.errors);
  }

  if (cachePruner) {
    const cutoff = new Date(
      now().getTime() - config.cachesDays * SECONDS_PER_DAY * 1000,
    );
    try {
      const cacheResult = await cachePruner.pruneCachesOlderThan(cutoff);
      cacheCount += cacheResult.deleted;
      errors.push(...cacheResult.errors);
    } catch (error) {
      errors.push(error);
    }
  }

  return {
    artifacts: artifactCount,
    auditLogs: auditLogCount,
    caches: cacheCount,
    errors,
    logs: logCount,
    notificationDeliveries: notificationDeliveryCount,
    webhookDeliveries: webhookCount,
  };
};

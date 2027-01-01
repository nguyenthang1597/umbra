import { auditLogs, user } from "@libs/database/schema";
import { and, desc, eq, lt, sql } from "drizzle-orm";

import type { Database } from "./transitions";

const SECONDS_PER_DAY = 86_400;
const SENSITIVE_KEY_PATTERN =
  /secret|token|password|authorization|private.?key|plaintext|^value$/i;

/** Removes keys that could accidentally contain secrets or credentials. */
export const scrubAuditMetadata = (
  input: Record<string, unknown> | undefined,
): Record<string, unknown> => {
  if (!input) {
    return {};
  }
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      continue;
    }
    if (value !== undefined) {
      clean[key] = value;
    }
  }
  return clean;
};

export interface AuditEventInput {
  action: string;
  actorUserId?: string | null;
  ipAddress?: string | null;
  metadata?: Record<string, unknown>;
  organizationId: string;
  resourceId?: string | null;
  resourceType: string;
}

/** Appends a single immutable audit event for an organization. */
export const recordAuditEvent = async (
  db: Database,
  input: AuditEventInput,
): Promise<void> => {
  await db.insert(auditLogs).values({
    action: input.action,
    actorUserId: input.actorUserId ?? null,
    ipAddress: input.ipAddress ?? null,
    metadata: scrubAuditMetadata(input.metadata),
    organizationId: input.organizationId,
    resourceId: input.resourceId ?? null,
    resourceType: input.resourceType,
  });
};

export interface ListAuditLogsInput {
  action?: string;
  before?: Date;
  limit?: number;
  organizationId: string;
  resourceType?: string;
}

const escapeLikePrefix = (prefix: string) =>
  prefix.replaceAll(/[\\%_]/g, (ch) => `\\${ch}`);

/** Lists organization audit logs newest-first with optional filters and cursor. */
export const listAuditLogs = (db: Database, input: ListAuditLogsInput) => {
  const conditions = [eq(auditLogs.organizationId, input.organizationId)];
  if (input.resourceType) {
    conditions.push(eq(auditLogs.resourceType, input.resourceType));
  }
  if (input.action) {
    const pattern = `${escapeLikePrefix(input.action)}%`;
    conditions.push(sql`${auditLogs.action} LIKE ${pattern} ESCAPE '\\'`);
  }
  if (input.before) {
    conditions.push(lt(auditLogs.createdAt, input.before));
  }

  return db
    .select({
      action: auditLogs.action,
      actorEmail: user.email,
      actorName: user.name,
      actorUserId: auditLogs.actorUserId,
      createdAt: auditLogs.createdAt,
      id: auditLogs.id,
      ipAddress: auditLogs.ipAddress,
      metadata: auditLogs.metadata,
      resourceId: auditLogs.resourceId,
      resourceType: auditLogs.resourceType,
    })
    .from(auditLogs)
    .leftJoin(user, eq(user.id, auditLogs.actorUserId))
    .where(and(...conditions))
    .orderBy(desc(auditLogs.createdAt))
    .limit(Math.min(Math.max(input.limit ?? 50, 1), 100));
};

/** Prunes audit log records older than `olderThanDays`. */
export const pruneExpiredAuditLogs = async (
  db: Database,
  olderThanDays: number,
  batchSize = 500,
): Promise<number> => {
  const seconds = olderThanDays * SECONDS_PER_DAY;
  const rows = await db.execute<{ id: string }>(sql`
    WITH expired AS (
      SELECT ${auditLogs.id}
      FROM ${auditLogs}
      WHERE ${auditLogs.createdAt} < now() - make_interval(secs => ${seconds})
      LIMIT ${batchSize}
    )
    DELETE FROM ${auditLogs} a
    USING expired e
    WHERE a.id = e.id
    RETURNING a.id
  `);
  return rows.length;
};

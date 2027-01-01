import { db } from "@deps/db";
import { listAuditLogs } from "@libs/ci";
import Elysia from "elysia";
import z from "zod";

import { access } from "../../plugins/access";

const listQuery = z.object({
  action: z.string().trim().min(1).max(100).optional(),
  before: z.iso.datetime().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  resourceType: z.string().trim().min(1).max(64).optional(),
});

export const auditRoutes = new Elysia({
  name: "audit",
  prefix: "/audit-logs",
})
  .use(access)
  .get(
    "/",
    {
      orgPermission: { audit: ["read"] },
      query: listQuery,
    },
    ({ organizationId, query }) =>
      listAuditLogs(db.client, {
        action: query.action,
        before: query.before ? new Date(query.before) : undefined,
        limit: query.limit,
        organizationId,
        resourceType: query.resourceType,
      }),
  );

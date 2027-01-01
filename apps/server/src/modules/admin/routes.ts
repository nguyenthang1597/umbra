import { db } from "@deps/db";
import {
  getOrganizationLimits,
  listOrganizationsWithLimits,
  updateOrganizationLimits,
} from "@libs/ci";
import Elysia from "elysia";
import z from "zod";

import { recordAudit } from "../../libs/audit";
import { NotFoundError } from "../../libs/errors";
import { access } from "../../plugins/access";

const orgParams = z.object({ organizationId: z.string().min(1).max(128) });

const limitsPatchBody = z
  .strictObject({
    allowGlobalFleet: z.boolean().optional(),
    maxArtifactBytes: z.number().int().min(0).optional(),
    maxCacheBytes: z.number().int().min(0).optional(),
    maxConcurrentJobs: z.number().int().min(0).optional(),
    maxJobTimeoutSeconds: z.number().int().min(1).optional(),
    maxLogBytes: z.number().int().min(0).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one limit field must be provided",
  });

export const adminRoutes = new Elysia({ name: "admin", prefix: "/admin" })
  .use(access)
  .get("/organizations", { platformAdmin: true }, () =>
    listOrganizationsWithLimits(db.client),
  )
  .get(
    "/organizations/:organizationId/limits",
    { params: orgParams, platformAdmin: true },
    async ({ params }) => {
      const limits = await getOrganizationLimits(
        db.client,
        params.organizationId,
      );
      if (!limits) {
        throw new NotFoundError("Organization not found");
      }
      return limits;
    },
  )
  .patch(
    "/organizations/:organizationId/limits",
    { body: limitsPatchBody, params: orgParams, platformAdmin: true },
    async ({ body, params, request, userId }) => {
      const limits = await updateOrganizationLimits(
        db.client,
        params.organizationId,
        body,
      );
      if (!limits) {
        throw new NotFoundError("Organization not found");
      }
      await recordAudit(request, {
        action: "admin.limits.update",
        actorUserId: userId,
        metadata: body,
        organizationId: params.organizationId,
        resourceId: params.organizationId,
        resourceType: "organization",
      });
      return limits;
    },
  );

import { db } from "@deps/db";
import { issueRegistrationToken, listRunners, revokeRunner } from "@libs/ci";
import Elysia from "elysia";
import z from "zod";

import { recordAudit } from "../../libs/audit";
import { NotFoundError } from "../../libs/errors";
import { access } from "../../plugins/access";

const runnerParams = z.object({ runnerId: z.uuid() });

export const runnerRoutes = new Elysia({ name: "runners" })
  .use(access)
  .get(
    "/runners",
    { orgPermission: { runner: ["read"] } },
    ({ organizationId }) =>
      listRunners(db.client, { organizationId, scope: "organization" }),
  )
  .post(
    "/runners/registration-tokens",
    { orgPermission: { runner: ["register"] } },
    async ({ organizationId, request, set, userId }) => {
      const issued = await issueRegistrationToken(db.client, {
        organizationId,
        userId,
      });
      await recordAudit(request, {
        action: "runner.token.create",
        actorUserId: userId,
        metadata: { expiresAt: issued.expiresAt },
        organizationId,
        resourceType: "runner",
      });
      set.status = 201;
      return issued;
    },
  )
  .post(
    "/runners/:runnerId/revoke",
    { orgPermission: { runner: ["revoke"] }, params: runnerParams },
    async ({ organizationId, params, request, userId }) => {
      const revoked = await revokeRunner(db.client, params.runnerId, {
        organizationId,
        scope: "organization",
      });
      if (!revoked) {
        throw new NotFoundError("Runner not found");
      }
      await recordAudit(request, {
        action: "runner.revoke",
        actorUserId: userId,
        metadata: { name: revoked.name },
        organizationId,
        resourceId: params.runnerId,
        resourceType: "runner",
      });
      return revoked;
    },
  )
  .get("/admin/fleet/runners", { platformAdmin: true }, () =>
    listRunners(db.client, { scope: "global" }),
  )
  .post(
    "/admin/fleet/registration-tokens",
    { platformAdmin: true },
    ({ set, userId }) => {
      set.status = 201;
      return issueRegistrationToken(db.client, {
        organizationId: null,
        userId,
      });
    },
  )
  .post(
    "/admin/fleet/runners/:runnerId/revoke",
    { params: runnerParams, platformAdmin: true },
    async ({ params }) => {
      const revoked = await revokeRunner(db.client, params.runnerId, {
        scope: "global",
      });
      if (!revoked) {
        throw new NotFoundError("Runner not found");
      }
      return revoked;
    },
  );

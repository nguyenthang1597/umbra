import { db } from "@deps/db";
import { issueRegistrationToken } from "@libs/ci";
import Elysia from "elysia";

import { access } from "../../plugins/access";

export const runnerRoutes = new Elysia({ name: "runners" })
  .use(access)
  .post(
    "/runners/registration-tokens",
    { orgPermission: { runner: ["register"] } },
    ({ organizationId, set, userId }) => {
      set.status = 201;
      return issueRegistrationToken(db.client, { organizationId, userId });
    },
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
  );

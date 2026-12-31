import { config } from "@config";
import { db } from "@deps/db";
import { requireGitHub } from "@deps/github";
import { schema } from "@libs/database";
import { asc, eq } from "drizzle-orm";
import Elysia from "elysia";
import z from "zod";

import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  isUniqueViolation,
} from "../../libs/errors";
import { access } from "../../plugins/access";
import { createInstallState, isValidInstallState } from "./state";

const { scmInstallations } = schema;

const columns = {
  accountLogin: scmInstallations.accountLogin,
  id: scmInstallations.id,
  installationId: scmInstallations.installationId,
  suspendedAt: scmInstallations.suspendedAt,
};

const wantsHtmlRedirect = (request: Request): boolean =>
  Boolean(config.webOrigin) &&
  (request.headers.get("accept")?.includes("text/html") ?? false);

const dashboardRedirect = (params: Record<string, string>): Response => {
  const target = new URL("/", config.webOrigin);
  for (const [key, value] of Object.entries(params)) {
    target.searchParams.set(key, value);
  }
  return Response.redirect(target.toString(), 302);
};

export const githubRoutes = new Elysia({ name: "github", prefix: "/github" })
  .use(access)
  .get(
    "/installations",
    { orgPermission: { project: ["create"] } },
    ({ organizationId }) =>
      db.client
        .select(columns)
        .from(scmInstallations)
        .where(eq(scmInstallations.organizationId, organizationId))
        .orderBy(asc(scmInstallations.accountLogin)),
  )
  .get(
    "/install-url",
    { orgPermission: { organization: ["update"] } },
    ({ organizationId, userId }) => ({
      url: requireGitHub().client.installUrl(
        createInstallState({ organizationId, userId }),
      ),
    }),
  )
  // Where GitHub sends the browser after the app is installed.
  .get(
    "/callback",
    {
      orgPermission: { organization: ["update"] },
      query: z.object({
        code: z.string().min(1),
        installation_id: z.coerce.number().int().positive(),
        state: z.string().min(1),
      }),
    },
    async ({ organizationId, query, request, userId }) => {
      const { client } = requireGitHub();
      const browserRedirect = wantsHtmlRedirect(request);

      if (!isValidInstallState(query.state, { organizationId, userId })) {
        if (browserRedirect) {
          return dashboardRedirect({
            github: "error",
            reason: "Invalid or expired installation state",
          });
        }
        throw new BadRequestError("Invalid or expired state");
      }
      const account = await client.verifyInstallationAdmin(
        query.installation_id,
        query.code,
      );
      if (!account) {
        if (browserRedirect) {
          return dashboardRedirect({
            github: "error",
            reason: "You must administer the GitHub account to link it",
          });
        }
        throw new ForbiddenError(
          "You must administer the GitHub account to link it",
        );
      }

      try {
        const [installation] = await db.client
          .insert(scmInstallations)
          .values({
            accountLogin: account.accountLogin,
            installationId: query.installation_id,
            organizationId,
          })
          .returning(columns);

        if (browserRedirect && installation) {
          return dashboardRedirect({
            account: installation.accountLogin,
            github: "linked",
          });
        }
        return installation;
      } catch (error) {
        if (isUniqueViolation(error)) {
          if (browserRedirect) {
            return dashboardRedirect({
              account: account.accountLogin,
              github: "already_linked",
            });
          }
          throw new ConflictError("This installation is already linked");
        }
        throw error;
      }
    },
  );

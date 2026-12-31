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
    ({ organizationId, userId }) => {
      const state = createInstallState({ organizationId, userId });
      const { client } = requireGitHub();
      return {
        connectUrl: client.authorizeUrl(state),
        url: client.installUrl(state),
      };
    },
  )
  // Where GitHub sends the browser after installing or authorizing the app.
  .get(
    "/callback",
    {
      orgPermission: { organization: ["update"] },
      query: z.object({
        code: z.string().min(1),
        installation_id: z.coerce.number().int().positive().optional(),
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

      // OAuth callback without installation_id: link existing admin installations,
      // or redirect to GitHub's install page if none are unlinked yet.
      if (query.installation_id === undefined) {
        const available = await client.listAdminInstallations(query.code);
        if (!available) {
          if (browserRedirect) {
            return dashboardRedirect({
              github: "error",
              reason: "GitHub authorization failed. Please try again.",
            });
          }
          throw new ForbiddenError("GitHub authorization failed");
        }

        const linked: {
          accountLogin: string;
          id: string;
          installationId: number;
          suspendedAt: Date | null;
        }[] = [];
        for (const item of available) {
          const [inserted] = await db.client
            .insert(scmInstallations)
            .values({
              accountLogin: item.accountLogin,
              installationId: item.installationId,
              organizationId,
              suspendedAt: item.suspendedAt,
            })
            .onConflictDoNothing()
            .returning(columns);
          if (inserted) {
            linked.push(inserted);
          }
        }

        if (linked.length === 0) {
          if (browserRedirect) {
            const nextState = createInstallState({ organizationId, userId });
            return Response.redirect(client.installUrl(nextState), 302);
          }
          return { linked: [] };
        }

        if (browserRedirect) {
          return dashboardRedirect({
            account: linked.map((item) => item.accountLogin).join(", "),
            github: "linked",
          });
        }
        return { linked };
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

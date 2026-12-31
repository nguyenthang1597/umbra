import type { statements } from "@libs/auth/permissions";

import { config } from "@config";
import { auth } from "@deps/auth";
import { APIError } from "better-auth/api";
import { Elysia } from "elysia";

import { ForbiddenError, UnauthorizedError } from "../libs/errors";

type Permissions = {
  [
    Resource in keyof typeof statements
  ]?: (typeof statements)[Resource][number][];
};

/**
 * Sessions travel in cookies, so a browser request that changes something must
 * come from our own origin. Better Auth only checks this for its own routes.
 */
const isForeignWrite = (request: Request) => {
  const origin = request.headers.get("origin");
  if (!origin || request.method === "GET" || request.method === "HEAD") {
    return false;
  }
  if (config.trustedOrigins.includes(origin)) {
    return false;
  }
  return origin !== new URL(config.baseUrl ?? request.url).origin;
};

export const isAllowed = async (
  headers: Headers,
  organizationId: string,
  permissions: Permissions,
) => {
  try {
    const { success } = await auth.api.hasPermission({
      body: { organizationId, permissions },
      headers,
    });
    return success;
  } catch (error) {
    // Thrown for someone who is not, or no longer, a member.
    if (error instanceof APIError) {
      return false;
    }
    throw error;
  }
};

export const access = new Elysia({ name: "access" }).macro({
  orgPermission: (permissions: Permissions) => ({
    async derive({ request }) {
      if (isForeignWrite(request)) {
        return new ForbiddenError("Cross-origin request");
      }
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        return new UnauthorizedError();
      }
      const organizationId = session.session.activeOrganizationId;
      if (
        !organizationId ||
        !(await isAllowed(request.headers, organizationId, permissions))
      ) {
        return new ForbiddenError();
      }
      return { organizationId, userId: session.user.id };
    },
  }),
  platformAdmin: {
    async derive({ request }) {
      if (isForeignWrite(request)) {
        return new ForbiddenError("Cross-origin request");
      }
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        return new UnauthorizedError();
      }
      if (!session.user.role?.split(",").includes("admin")) {
        return new ForbiddenError();
      }
      return { userId: session.user.id };
    },
  },
});

import { auth } from "@deps/auth";
import Elysia from "elysia";

import { UnauthorizedError } from "../../libs/errors";

export const authRoutes = new Elysia({ name: "auth", prefix: "/auth" })
  .mount(auth.handler)
  .macro({
    auth: {
      async derive({ request: { headers } }) {
        const session = await auth.api.getSession({
          headers,
        });
        if (!session) {
          return new UnauthorizedError();
        }
        return session;
      },
    },
  });

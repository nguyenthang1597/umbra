import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import { redisStorage } from "@better-auth/redis-storage";
import { config } from "@config";
import { ac, roles } from "@libs/auth/permissions";
import { schema } from "@libs/database";
import { betterAuth } from "better-auth/minimal";
import { admin, openAPI, organization } from "better-auth/plugins";

import { CLIENT_IP_HEADER } from "../plugins/client-ip";
import { db } from "./db";
import { logger } from "./logger";
import { emailVerificationQueue } from "./queues";
import { redis } from "./redis";

const authLogger = logger.child({ module: "auth" });

export const auth = betterAuth({
  advanced: {
    cookiePrefix: "umbra",
    database: {
      generateId: () => Bun.randomUUIDv7(),
    },
    ipAddress: {
      ipAddressHeaders: [CLIENT_IP_HEADER],
    },
    useSecureCookies: true,
  },
  basePath: "/",
  database: drizzleAdapter(db.client, {
    provider: "pg",
    schema,
    transaction: true,
  }),
  emailAndPassword: {
    autoSignIn: true,
    enabled: true,
    maxPasswordLength: 128,
    minPasswordLength: 8,
    password: {
      hash: (password) => Bun.password.hash(password),
      verify: ({ hash, password }) => Bun.password.verify(password, hash),
    },
    requireEmailVerification: true,
  },
  emailVerification: {
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ token, user }) => {
      // No fixed jobId: BullMQ would silently drop a resend while the
      // previous job is retained.
      await emailVerificationQueue
        .add({
          name: user.name,
          token,
        })
        .catch((error) =>
          // The token and URL grant access to the account; never log them.
          authLogger.error(
            { err: error, userId: user.id },
            "Failed to add email verification",
          ),
        );
    },
  },
  plugins: [openAPI(), admin(), organization({ ac, roles })],
  rateLimit: {
    customRules: {
      "/forget-password": { max: 3, window: 60 },
      "/sign-in/email": { max: 5, window: 60 },
      "/sign-up/email": { max: 5, window: 60 },
    },
    enabled: true,
    max: 100,
    storage: "secondary-storage",
    window: 60,
  },
  secondaryStorage: redisStorage({
    client: redis,
    keyPrefix: "umbra:",
  }),
  secrets: config.secrets,
  session: {
    preserveSessionInDatabase: true,
    storeSessionInDatabase: true,
  },
  verification: {
    storeInDatabase: true,
  },
});

// oxlint-disable-next-line init-declarations
let cached: ReturnType<typeof auth.api.generateOpenAPISchema>;
const loadSpec = () => (cached ??= auth.api.generateOpenAPISchema());

export const getAuthOpenAPI = async (basePrefix = "/") => {
  const { paths, components } = await loadSpec();
  const prefixedPaths = Object.fromEntries(
    Object.entries(paths).map(([route, methods]) => {
      for (const op of Object.values(methods)) {
        op.tags = ["Auth"];
      }
      return [`${basePrefix}${route}`, methods];
    }),
  );
  return { components, paths: prefixedPaths };
};

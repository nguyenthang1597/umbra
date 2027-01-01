import { config } from "@config";
import { getAuthOpenAPI } from "@deps/auth";
import { logger } from "@deps/logger";
import { redis } from "@deps/redis";
import openapi from "@elysia/openapi";
import Elysia from "elysia";

import { adminRoutes } from "./modules/admin/routes";
import { auditRoutes } from "./modules/audit/routes";
import { authRoutes } from "./modules/auth/routes";
import { githubRoutes } from "./modules/github/routes";
import { webhookRoutes } from "./modules/github/webhooks";
import { jobRoutes } from "./modules/jobs/routes";
import { metricsRoutes } from "./modules/metrics/routes";
import { notificationRoutes } from "./modules/notifications/routes";
import { pipelineRoutes } from "./modules/pipelines/routes";
import { projectRoutes } from "./modules/projects/routes";
import { secretRoutes } from "./modules/projects/secrets";
import { runnerRoutes } from "./modules/runners/routes";
import { clientIp } from "./plugins/client-ip";
import { createCorsPlugin } from "./plugins/cors";
import { errors } from "./plugins/errors";
import { metadata } from "./plugins/macro";
import {
  createRateLimitPlugin,
  createRedisRateLimitStore,
} from "./plugins/rate-limit";

const authSpec = await getAuthOpenAPI("/v1/auth");

const v1 = new Elysia({ name: "v1", prefix: "/v1" })
  .use(
    openapi({
      documentation: {
        //@ts-expect-error -- IGNORE ---
        components: authSpec.components,
        info: {
          title: "Umbra API",
          version: "1.0.0",
        },
        //@ts-expect-error -- IGNORE ---
        paths: authSpec.paths,
      },
      exclude: {
        paths: [/^\/v2/],
      },
    }),
  )
  .use(authRoutes)
  .use(adminRoutes)
  .use(auditRoutes)
  .use(notificationRoutes)
  .use(projectRoutes)
  .use(secretRoutes)
  .use(pipelineRoutes)
  .use(jobRoutes)
  .use(runnerRoutes)
  .use(githubRoutes);

export const app = new Elysia({})
  .use(createCorsPlugin(config.trustedOrigins))
  .use(errors)
  .use(clientIp())
  .use(
    createRateLimitPlugin({
      enabled: config.rateLimit.enabled,
      limits: config.rateLimit.limits,
      onStoreError: (error) => {
        logger.warn({ err: error }, "Rate limiter store failed; failing open");
      },
      store: createRedisRateLimitStore(redis),
      windowSeconds: config.rateLimit.windowSeconds,
    }),
  )
  .use(metadata().as("global"))
  .use(v1)
  .use(metricsRoutes)
  .use(webhookRoutes)
  .get("/healthz", () => "ok")
  .get(
    "/",
    { auth: true },
    ({ requestId }) => `Hello, world! Request ID: ${requestId}`,
  );

export type App = typeof app;

import { getAuthOpenAPI } from "@deps/auth";
import openapi from "@elysia/openapi";
import Elysia from "elysia";

import { authRoutes } from "./modules/auth/routes";
import { githubRoutes } from "./modules/github/routes";
import { webhookRoutes } from "./modules/github/webhooks";
import { pipelineRoutes } from "./modules/pipelines/routes";
import { projectRoutes } from "./modules/projects/routes";
import { secretRoutes } from "./modules/projects/secrets";
import { runnerRoutes } from "./modules/runners/routes";
import { clientIp } from "./plugins/client-ip";
import { errors } from "./plugins/errors";
import { metadata } from "./plugins/macro";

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
  .use(projectRoutes)
  .use(secretRoutes)
  .use(pipelineRoutes)
  .use(runnerRoutes)
  .use(githubRoutes);

export const app = new Elysia({})
  .use(errors)
  .use(clientIp())
  .use(metadata().as("global"))
  .use(v1)
  .use(webhookRoutes)
  .get(
    "/",
    { auth: true },
    ({ requestId }) => `Hello, world! Request ID: ${requestId}`,
  );

export type App = typeof app;

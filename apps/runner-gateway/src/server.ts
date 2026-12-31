import { createConnectRouter } from "@connectrpc/connect";
import { createFetchHandler } from "@connectrpc/connect/protocol";
import { createUmbraMetrics, PROMETHEUS_CONTENT_TYPE } from "@libs/metrics";
import { RunnerService } from "@libs/proto";

import { createRunnerService, type GatewayDeps } from "./service";

/** Creates a Fetch-compatible HTTP handler serving RunnerService over Connect. */
export const createGatewayHandler = (deps: GatewayDeps) => {
  const metrics = deps.metrics ?? createUmbraMetrics();
  const router = createConnectRouter();
  router.service(RunnerService, createRunnerService({ ...deps, metrics }));

  const routes = new Map(
    router.handlers.map((handler) => [
      handler.requestPath,
      createFetchHandler(handler),
    ]),
  );

  return (request: Request): Promise<Response> | Response => {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/healthz") {
      return new Response("ok", { status: 200 });
    }
    if (request.method === "GET" && pathname === "/metrics") {
      return new Response(metrics.render(), {
        headers: { "content-type": PROMETHEUS_CONTENT_TYPE },
        status: 200,
      });
    }
    const handler = routes.get(pathname);
    if (!handler) {
      return new Response("Not Found", { status: 404 });
    }
    return handler(request);
  };
};

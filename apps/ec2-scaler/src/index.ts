import { EC2Client } from "@aws-sdk/client-ec2";
import { createDb } from "@libs/database";
import { createLogger } from "@libs/logger";
import { createUmbraMetrics, PROMETHEUS_CONTENT_TYPE } from "@libs/metrics";

import { parseScalerConfig } from "./config";
import { createAwsEc2Client } from "./ec2";
import { createPgScalerStore, reconcileFleet } from "./scaler";

const config = parseScalerConfig(process.env);
const logger = createLogger({
  env: config.env,
  level: "info",
  namespace: "ec2-scaler",
  pretty: process.env.NODE_ENV !== "production",
});

const database = createDb(config.databaseUrl, {});
const metrics = createUmbraMetrics();
const awsClient = new EC2Client({ region: config.awsRegion });
const ec2 = createAwsEc2Client(awsClient, config);
const store = createPgScalerStore(database.client);

const metricsServer = config.metricsPort
  ? Bun.serve({
      fetch(request) {
        const { pathname } = new URL(request.url);
        if (request.method === "GET" && pathname === "/metrics") {
          return new Response(metrics.render(), {
            headers: { "content-type": PROMETHEUS_CONTENT_TYPE },
          });
        }
        if (request.method === "GET" && pathname === "/healthz") {
          return new Response("ok");
        }
        return new Response("Not Found", { status: 404 });
      },
      port: config.metricsPort,
    })
  : undefined;

let stopping = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let running: Promise<void> | undefined;

const tick = async () => {
  try {
    const result = await reconcileFleet({ config, ec2, logger, store });
    metrics.fleetSize.set(result.booting, { provider: "ec2", state: "booting" });
    metrics.fleetSize.set(result.idle, { provider: "ec2", state: "idle" });
    metrics.fleetSize.set(result.busy, { provider: "ec2", state: "busy" });
    for (const item of result.launched) {
      metrics.ec2LaunchesTotal.inc({
        capacity_type: item.capacityType,
        fallback: item.fallbackUsed ? "true" : "false",
      });
    }
    for (const item of result.terminated) {
      metrics.ec2TerminationsTotal.inc({ reason: item.reason });
    }
    logger.debug(
      {
        booting: result.booting,
        busy: result.busy,
        demand: result.demand,
        idle: result.idle,
        launched: result.launched.length,
        terminated: result.terminated.length,
      },
      "EC2 fleet reconciliation complete",
    );
  } catch (error) {
    logger.error({ err: error }, "EC2 fleet reconciliation failed");
  }
};

const scheduleNext = () => {
  if (stopping) {
    return;
  }
  timer = setTimeout(() => {
    running = tick().finally(() => {
      running = undefined;
      scheduleNext();
    });
  }, config.pollIntervalSeconds * 1000);
};

logger.info(
  {
    amiId: config.amiId,
    arch: config.arch,
    fleetName: config.fleetName,
    instanceType: config.instanceType,
    maxFleetSize: config.maxFleetSize,
    preferSpot: config.preferSpot,
    region: config.awsRegion,
    runnerLabels: config.runnerLabels,
  },
  "EC2 scaler started",
);

const startPolling = () => {
  running = tick().finally(() => {
    running = undefined;
    scheduleNext();
  });
};

startPolling();

const shutdown = async () => {
  if (stopping) {
    return;
  }
  stopping = true;
  logger.info("Shutting down EC2 scaler...");
  if (timer) {
    clearTimeout(timer);
  }
  // oxlint-disable-next-line no-undef
  setTimeout(() => process.exit(1), 10_000).unref();
  await running;
  await metricsServer?.stop();
  awsClient.destroy();
  await database.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

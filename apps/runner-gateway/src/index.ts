import { createDb } from "@libs/database";
import { createGitHub } from "@libs/github";
import { createLogger } from "@libs/logger";
import { createObjectStore, createWakeupHub } from "@libs/storage";
import Redis from "ioredis";

import { loadConfig } from "./config";
import { createGatewayHandler } from "./server";

const config = loadConfig(Bun.env);

const logger = createLogger({
  env: config.env,
  level: "info",
  namespace: "runner-gateway",
  pretty: process.env.NODE_ENV !== "production",
});

const database = createDb(config.databaseUrl, {});
const redis = new Redis(config.redisUrl, {
  commandTimeout: 2000,
  maxRetriesPerRequest: 1,
});
redis.on("error", (err) => {
  logger.error({ err }, "Redis error");
});

const wakeup = createWakeupHub(config.redisUrl, (err) => {
  logger.error({ err }, "Redis wake-up subscriber error");
});
const store = createObjectStore(config.storage);
const scm = config.github ? createGitHub(config.github) : undefined;

try {
  await store.ensureBucket();
} catch (error) {
  logger.warn({ err: error }, "Could not ensure S3 bucket at startup");
}

const handler = createGatewayHandler({
  db: database.client,
  keyring: config.keyring,
  logger,
  redis,
  registry: config.registry,
  scm,
  store,
  wakeup,
});

const server = Bun.serve({
  fetch: handler,
  // Long-poll ClaimJob requests hold connections open up to 30s.
  idleTimeout: 60,
  port: config.port,
});

logger.info(
  `Runner gateway listening on port ${server.port} in ${config.env} mode.`,
);

let stopping = false;
const shutdown = async () => {
  if (stopping) {
    return;
  }
  stopping = true;
  logger.info("Shutting down runner gateway...");
  setTimeout(() => process.exit(1), 10_000).unref();
  await server.stop();
  await wakeup.close();
  redis.disconnect();
  await database.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

import { reportStatuses, sweepJobs } from "@libs/ci";
import { createDb } from "@libs/database";
import { EMAIL_VERIFICATION_JOB } from "@libs/events/jobs";
import { createGitHub } from "@libs/github";
// oxlint-disable no-magic-numbers id-length
import { createLogger } from "@libs/logger";
import { createJobWorker, type JobWorkerOptions } from "@libs/queue";

import { config } from "./config";
import { createSendVerificationEmailJobProcessor } from "./jobs/send-verification-email";
import { startLoop } from "./loop";

const SWEEP_INTERVAL_MS = 5000;
const REPORT_INTERVAL_MS = 2000;

const logger = createLogger({
  env: config.env,
  level: "info",
  namespace: "worker",
  pretty: process.env.NODE_ENV !== "production",
});

const options: JobWorkerOptions = {
  onError: (err, context) => logger.error({ err }, context),
  redisUrl: config.redisUrl,
};

const workers = [
  createJobWorker(
    EMAIL_VERIFICATION_JOB,
    createSendVerificationEmailJobProcessor(logger),
    options,
  ),
];

const database = createDb(config.databaseUrl, {});

/** Logs what a pass could not do; the next pass tries again. */
const logErrors = (errors: unknown[], message: string) => {
  for (const err of errors) {
    logger.error({ err }, message);
  }
};

const loops = [
  startLoop(
    async () => {
      const { errors } = await sweepJobs(database.client);
      logErrors(errors, "Could not settle a job");
    },
    SWEEP_INTERVAL_MS,
    (err) => logger.error({ err }, "Sweep failed"),
  ),
];

if (config.github) {
  const github = createGitHub(config.github);
  loops.push(
    startLoop(
      async () => {
        const { errors } = await reportStatuses(database.client, github);
        logErrors(errors, "Could not report a pipeline status");
      },
      REPORT_INTERVAL_MS,
      (err) => logger.error({ err }, "Status reporting failed"),
    ),
  );
}

logger.info("Worker started");

let stopping = false;
const shutdown = async () => {
  if (stopping) {
    return;
  }
  stopping = true;
  logger.info("Shutting down worker...");
  // An unfinished job is picked up again by another worker.
  // oxlint-disable-next-line no-undef
  setTimeout(() => process.exit(1), 10_000).unref();
  await Promise.all([...workers, ...loops].map((item) => item.close()));
  await database.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

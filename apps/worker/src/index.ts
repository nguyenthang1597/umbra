import {
  dispatchPendingNotifications,
  findAttemptsNeedingArchive,
  recordAttemptLogUri,
  reportStatuses,
  runRetentionPass,
  sweepJobs,
  sweepStaleRunners,
} from "@libs/ci";
import { createDb } from "@libs/database";
import { EMAIL_VERIFICATION_JOB } from "@libs/events/jobs";
import { createGitHub } from "@libs/github";
// oxlint-disable no-magic-numbers id-length
import { createLogger, jobLogContext } from "@libs/logger";
import { createUmbraMetrics, PROMETHEUS_CONTENT_TYPE } from "@libs/metrics";
import { createJobWorker, type JobWorkerOptions } from "@libs/queue";
import {
  archiveAttemptLogs,
  createObjectStore,
  createWorkerWakeupSubscriber,
  markLogStreamDone,
  pruneExpiredRegistryCaches,
  publishJobWakeup,
  publishNotificationWakeup,
  publishReportWakeup,
} from "@libs/storage";
import Redis from "ioredis";

import { config } from "./config";
import { createSendVerificationEmailJobProcessor } from "./jobs/send-verification-email";
import { startLoop } from "./loop";

const SWEEP_INTERVAL_MS = 5000;
const REPORT_FALLBACK_INTERVAL_MS = 20_000;
const ARCHIVE_INTERVAL_MS = 5000;
const NOTIFICATION_FALLBACK_INTERVAL_MS = 20_000;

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
    createSendVerificationEmailJobProcessor(logger, {
      email: config.email,
      env: config.env,
    }),
    options,
  ),
];

const database = createDb(config.databaseUrl, {});
const metrics = createUmbraMetrics();
const redis = new Redis(config.redisUrl, {
  commandTimeout: 2000,
  maxRetriesPerRequest: 1,
});
redis.on("error", (err) => logger.error({ err }, "Redis error"));

/** Logs what a pass could not do; the next pass tries again. */
const logErrors = (errors: unknown[], message: string) => {
  for (const err of errors) {
    logger.error({ err }, message);
  }
};

const store = config.storage ? createObjectStore(config.storage) : undefined;
const cachePruner = config.registry
  ? {
      pruneCachesOlderThan: (cutoff: Date) =>
        pruneExpiredRegistryCaches(config.registry!, cutoff),
    }
  : undefined;

const loops = [
  startLoop(
    async () => {
      const {
        errors,
        leaseExpiries,
        queueTimeouts,
        queued,
        runTimeouts,
        settled,
      } = await sweepJobs(database.client);
      logErrors(errors, "Could not settle a job");
      if (leaseExpiries > 0) {
        metrics.leaseExpiriesTotal.inc({}, leaseExpiries);
      }
      if (runTimeouts > 0) {
        metrics.jobTimeoutsTotal.inc({ kind: "run" }, runTimeouts);
      }
      if (queueTimeouts > 0) {
        metrics.jobTimeoutsTotal.inc({ kind: "queue" }, queueTimeouts);
      }
      for (const item of settled) {
        logger.info(
          {
            ...jobLogContext(item.job_id, item.attempt),
            reason: item.reason,
            retried: item.retried,
          },
          "Sweeper settled job",
        );
      }
      if (queued.length > 0) {
        await publishJobWakeup(redis);
      }
      if (settled.length > 0) {
        await Promise.all([
          publishReportWakeup(redis),
          publishNotificationWakeup(redis),
        ]);
      }
      const offlinedRunners = await sweepStaleRunners(database.client);
      if (offlinedRunners > 0) {
        logger.info(
          { count: offlinedRunners },
          "Marked stale runners offline",
        );
      }
    },
    SWEEP_INTERVAL_MS,
    (err) => logger.error({ err }, "Sweep failed"),
  ),
  startLoop(
    async () => {
      const summary = await runRetentionPass({
        cachePruner,
        config: config.retention,
        db: database.client,
        store,
      });
      logErrors(summary.errors, "Retention pass encountered an error");
      if (summary.logs > 0) {
        metrics.retentionDeletedTotal.inc({ resource: "logs" }, summary.logs);
      }
      if (summary.artifacts > 0) {
        metrics.retentionDeletedTotal.inc(
          { resource: "artifacts" },
          summary.artifacts,
        );
      }
      if (summary.caches > 0) {
        metrics.retentionDeletedTotal.inc(
          { resource: "caches" },
          summary.caches,
        );
      }
      if (summary.webhookDeliveries > 0) {
        metrics.retentionDeletedTotal.inc(
          { resource: "webhook_deliveries" },
          summary.webhookDeliveries,
        );
      }
      if (
        summary.logs > 0 ||
        summary.artifacts > 0 ||
        summary.caches > 0 ||
        summary.webhookDeliveries > 0
      ) {
        logger.info(
          {
            artifacts: summary.artifacts,
            caches: summary.caches,
            logs: summary.logs,
            webhook_deliveries: summary.webhookDeliveries,
          },
          "Retention pass completed",
        );
      }
    },
    config.retention.intervalSeconds * 1000,
    (err) => logger.error({ err }, "Retention pass failed"),
  ),
];

if (store) {
  loops.push(
    startLoop(
      async () => {
        const pending = await findAttemptsNeedingArchive(database.client);
        for (const attempt of pending) {
          try {
            const logUri = await archiveAttemptLogs(store, attempt);
            await recordAttemptLogUri(database.client, {
              attempt: attempt.attempt,
              jobId: attempt.jobId,
              logUri,
            });
            await markLogStreamDone(redis, {
              attempt: attempt.attempt,
              jobId: attempt.jobId,
              status: "FINISHED",
            }).catch((error: unknown) => {
              logger.debug(
                {
                  ...jobLogContext(attempt.jobId, attempt.attempt),
                  err: error,
                },
                "Could not emit done sentinel to live log stream",
              );
            });
          } catch (error) {
            logger.error(
              {
                ...jobLogContext(attempt.jobId, attempt.attempt),
                err: error,
              },
              "Could not archive attempt logs",
            );
          }
        }
      },
      ARCHIVE_INTERVAL_MS,
      (err) => logger.error({ err }, "Log archival pass failed"),
    ),
  );
}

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

let reportLoop: ReturnType<typeof startLoop> | undefined;
if (config.github) {
  const github = createGitHub(config.github);
  reportLoop = startLoop(
    async () => {
      const { errors } = await reportStatuses(database.client, github, {
        detailsBaseUrl: config.webOrigin,
      });
      logErrors(errors, "Could not report a pipeline status");
    },
    REPORT_FALLBACK_INTERVAL_MS,
    (err) => logger.error({ err }, "Status reporting failed"),
  );
  loops.push(reportLoop);
}

const notificationLoop = startLoop(
  async () => {
    const { delivered, errors, failed } = await dispatchPendingNotifications(
      database.client,
      {
        allowPrivate: config.allowPrivateWebhookUrls,
        detailsBaseUrl: config.webOrigin,
        keyring: config.keyring,
      },
    );
    logErrors(errors, "Could not deliver a notification");
    if (delivered > 0 || failed > 0) {
      logger.info(
        { delivered, failed },
        "Notification dispatch pass completed",
      );
    }
  },
  NOTIFICATION_FALLBACK_INTERVAL_MS,
  (err) => logger.error({ err }, "Notification dispatch loop failed"),
);
loops.push(notificationLoop);

const wakeupSubscriber = createWorkerWakeupSubscriber(config.redisUrl, {
  onError: (err) => logger.warn({ err }, "Worker wake-up subscriber error"),
  onNotification: () => notificationLoop.wake(),
  onReport: () => reportLoop?.wake(),
});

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
  await wakeupSubscriber.close();
  await Promise.all([...workers, ...loops].map((item) => item.close()));
  await metricsServer?.stop();
  redis.disconnect();
  await database.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

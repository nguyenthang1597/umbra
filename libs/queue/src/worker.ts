import type { z, ZodType } from "zod";

import { UnrecoverableError, Worker, type Job } from "bullmq";
import Redis from "ioredis";

import type { JobContract, JobWorkerOptions } from "./types";

const DEFAULT_CONCURRENCY = 5;

/**
 * Delivery is at least once: a job runs again if it fails or the worker dies,
 * so processors must be safe to repeat.
 */
export const createJobWorker = <TData extends ZodType>(
  contract: JobContract<TData>,
  processor: (data: z.output<TData>, job: Job) => Promise<void>,
  { redisUrl, onError, concurrency = DEFAULT_CONCURRENCY }: JobWorkerOptions,
) => {
  // Workers block on Redis, so BullMQ requires unlimited retries.
  // oxlint-disable-next-line unicorn/no-null
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const worker = new Worker(
    contract.queue,
    async (job) => {
      const parsed = contract.data.safeParse(job.data);
      // Retrying can't fix a malformed payload.
      if (!parsed.success) {
        throw new UnrecoverableError(parsed.error.message);
      }
      await processor(parsed.data, job);
    },
    { concurrency, connection },
  );
  worker.on("error", (err) => onError(err, `worker ${contract.queue}`));
  worker.on("failed", (job, err) => {
    const context = job
      ? `job ${contract.queue} ${job.id}`
      : `job ${contract.queue}`;
    onError(err, context);
  });

  return {
    /** Waits for running jobs to finish. */
    async close() {
      await worker.close();
      connection.disconnect();
    },
  };
};

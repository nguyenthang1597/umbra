import type { z, ZodType } from "zod";

import { Queue } from "bullmq";
import { Redis } from "ioredis";

import type { JobContract, JobQueueOptions } from "./types";

const DEFAULT_BACKOFF = { delay: 1000, type: "exponential" };
// oxlint-disable-next-line no-magic-numbers
const DEFAULT_REMOVE_ON_COMPLETE = { age: 60 * 60, count: 1000 };
// oxlint-disable-next-line no-magic-numbers
const DEFAULT_REMOVE_ON_FAIL = { age: 7 * 24 * 60 * 60 };

export const createJobQueue = <TData extends ZodType>(
  contract: JobContract<TData>,
  { onError, redisUrl }: JobQueueOptions,
) => {
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
  const queue = new Queue(contract.queue, {
    connection,
    defaultJobOptions: {
      attempts: 5,
      backoff: DEFAULT_BACKOFF,
      removeOnComplete: DEFAULT_REMOVE_ON_COMPLETE,
      removeOnFail: DEFAULT_REMOVE_ON_FAIL,
    },
  });

  queue.on("error", (err) => onError(err, `queue ${contract.queue}`));

  /** Adding the same `jobId` again is ignored while that job is retained. */
  const add = async (
    data: z.input<TData>,
    options: { jobId?: string } = {},
  ): Promise<void> => {
    await queue.add(contract.queue, contract.data.parse(data), options);
  };

  const close = async (): Promise<void> => {
    await queue.close();
    await connection.quit().catch(() => connection.disconnect());
  };

  return {
    add,
    close,
  };
};

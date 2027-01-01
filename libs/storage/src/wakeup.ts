import Redis from "ioredis";

export const JOB_WAKEUP_CHANNEL = "ci:jobs:wakeup";
export const REPORT_WAKEUP_CHANNEL = "ci:reports:wakeup";
export const NOTIFICATION_WAKEUP_CHANNEL = "ci:notifications:wakeup";

const publishSignal = async (
  redis: Pick<Redis, "publish">,
  channel: string,
  payload: string,
) => {
  try {
    await redis.publish(channel, payload);
    return true;
  } catch {
    return false;
  }
};

/**
 * Best-effort wake-up signal after jobs become QUEUED. Never throws because a
 * missed signal only costs one long-poll interval.
 */
export const publishJobWakeup = (
  redis: Pick<Redis, "publish">,
  organizationId?: string,
) => publishSignal(redis, JOB_WAKEUP_CHANNEL, organizationId ?? "*");

/**
 * Best-effort wake-up signal after a pipeline's status changes so the worker
 * reports GitHub check runs immediately instead of waiting for fallback polling.
 */
export const publishReportWakeup = (redis: Pick<Redis, "publish">) =>
  publishSignal(redis, REPORT_WAKEUP_CHANNEL, "1");

/**
 * Best-effort wake-up signal after notification deliveries are enqueued so the
 * worker dispatches them immediately instead of waiting for fallback polling.
 */
export const publishNotificationWakeup = (redis: Pick<Redis, "publish">) =>
  publishSignal(redis, NOTIFICATION_WAKEUP_CHANNEL, "1");

interface Waiter {
  organizationId: string | null;
  wake: () => void;
}

export type WaitOutcome = "woken" | "timeout" | "aborted";

/**
 * Maintains a single Redis Pub/Sub subscriber for the process and dispatches
 * wake-up notifications to waiting ClaimJob long-polls.
 */
export const createWakeupHub = (
  redisUrl: string,
  onError?: (error: unknown) => void,
) => {
  const subscriber = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
  });
  const waiters = new Set<Waiter>();
  let closed = false;

  subscriber.on("error", (err) => {
    onError?.(err);
  });

  subscriber.on("message", (channel, message) => {
    if (channel !== JOB_WAKEUP_CHANNEL) {
      return;
    }
    for (const waiter of waiters) {
      if (
        message === "*" ||
        waiter.organizationId === null ||
        waiter.organizationId === message
      ) {
        waiter.wake();
      }
    }
  });

  const ready = subscriber.subscribe(JOB_WAKEUP_CHANNEL).catch((error) => {
    onError?.(error);
  });

  const wait = (
    organizationId: string | null,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WaitOutcome> => {
    if (closed || signal?.aborted) {
      return Promise.resolve("aborted");
    }
    if (timeoutMs <= 0) {
      return Promise.resolve("timeout");
    }

    return new Promise<WaitOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: WaitOutcome) => {
        if (settled) {
          return;
        }
        settled = true;
        waiters.delete(waiter);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const onAbort = () => finish("aborted");
      const waiter: Waiter = {
        organizationId,
        wake: () => finish("woken"),
      };
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  const close = () => {
    closed = true;
    for (const waiter of waiters) {
      waiter.wake();
    }
    waiters.clear();
    subscriber.disconnect();
    return Promise.resolve();
  };

  return { close, ready, wait };
};

export type WakeupHub = ReturnType<typeof createWakeupHub>;

export interface WorkerWakeupHandlers {
  onError?: (error: unknown) => void;
  onNotification?: () => void;
  onReport?: () => void;
}

/**
 * Maintains a single Redis Pub/Sub subscriber for background worker loops so
 * status reporting and outbound notification dispatch wake up immediately.
 */
export const createWorkerWakeupSubscriber = (
  redisUrl: string,
  handlers: WorkerWakeupHandlers,
) => {
  const subscriber = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
  });
  let closed = false;

  subscriber.on("error", (err) => {
    handlers.onError?.(err);
  });

  subscriber.on("message", (channel) => {
    if (closed) {
      return;
    }
    if (channel === REPORT_WAKEUP_CHANNEL) {
      handlers.onReport?.();
    } else if (channel === NOTIFICATION_WAKEUP_CHANNEL) {
      handlers.onNotification?.();
    }
  });

  const ready = subscriber
    .subscribe(REPORT_WAKEUP_CHANNEL, NOTIFICATION_WAKEUP_CHANNEL)
    .catch((error) => {
      handlers.onError?.(error);
    });

  const close = () => {
    closed = true;
    subscriber.disconnect();
    return Promise.resolve();
  };

  return { close, ready };
};

export type WorkerWakeupSubscriber = ReturnType<
  typeof createWorkerWakeupSubscriber
>;

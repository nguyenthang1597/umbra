import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import Redis from "ioredis";

import {
  createWorkerWakeupSubscriber,
  publishNotificationWakeup,
  publishReportWakeup,
} from "./wakeup";

const redisUrl = process.env.TEST_REDIS_URL;

const waitUntil = async (predicate: () => boolean, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for wake-up signal");
};

describe.skipIf(!redisUrl)("worker wake-up pub/sub against real Redis", () => {
  let publisher: Redis;

  beforeAll(() => {
    publisher = new Redis(redisUrl!, {
      commandTimeout: 2000,
      maxRetriesPerRequest: 1,
    });
  });

  afterAll(async () => {
    await publisher.quit();
  });

  test("delivers report and notification wake-ups on separate channels", async () => {
    let reportWakes = 0;
    let notificationWakes = 0;

    const sub = createWorkerWakeupSubscriber(redisUrl!, {
      onNotification: () => {
        notificationWakes += 1;
      },
      onReport: () => {
        reportWakes += 1;
      },
    });
    await sub.ready;

    try {
      expect(await publishReportWakeup(publisher)).toBe(true);
      await waitUntil(() => reportWakes === 1);
      expect(notificationWakes).toBe(0);

      expect(await publishNotificationWakeup(publisher)).toBe(true);
      await waitUntil(() => notificationWakes === 1);
      expect(reportWakes).toBe(1);
    } finally {
      await sub.close();
    }
  });
});

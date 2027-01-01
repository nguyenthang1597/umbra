import { logStreamKey, markLogStreamDone, type StreamEvent } from "@libs/storage";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import Redis from "ioredis";

import { compareStreamIds, LogStreamMultiplexer } from "./log-multiplexer";

const textOf = (events: StreamEvent[]) =>
  events.map((e) => (e.done ? `DONE:${e.status}` : e.record.data));

const waitUntil = async (predicate: () => boolean, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for stream condition");
};

describe("compareStreamIds", () => {
  test("compares Redis Stream ms-seq IDs numerically", () => {
    expect(compareStreamIds("0-0", "0-0")).toBe(0);
    expect(compareStreamIds("1000-0", "1000-1")).toBe(-1);
    expect(compareStreamIds("1000-10", "1000-2")).toBe(1);
    expect(compareStreamIds("999-99", "1000-0")).toBe(-1);
    expect(compareStreamIds("1700000000000-0", "1700000000000-0")).toBe(0);
  });
});

const redisUrl = process.env.TEST_REDIS_URL;

describe.skipIf(!redisUrl)(
  "LogStreamMultiplexer against real Redis",
  () => {
    let redis: Redis;
    const createdKeys: string[] = [];

    beforeAll(() => {
      redis = new Redis(redisUrl!, {
        commandTimeout: 2000,
        maxRetriesPerRequest: 1,
      });
    });

    afterAll(async () => {
      if (createdKeys.length > 0) {
        await redis.del(...createdKeys);
      }
      await redis.quit();
    });

    const addLog = (streamKey: string, seq: number, text: string) =>
      redis.xadd(
        streamKey,
        "*",
        "seq",
        String(seq),
        "step",
        "build",
        "ts",
        String(Date.now()),
        "data",
        text,
      );

    test("multiplexes many viewers across multiple jobs onto one Redis connection with Last-Event-ID resume and zero duplicates", async () => {
      const jobA = Bun.randomUUIDv7();
      const jobB = Bun.randomUUIDv7();
      const keyA = logStreamKey(jobA, 1);
      const keyB = logStreamKey(jobB, 1);
      createdKeys.push(keyA, keyB);

      // Seed historical entries on jobA before any viewer subscribes.
      const id1 = (await addLog(keyA, 1, "line-1\n"))!;
      await addLog(keyA, 2, "line-2\n");

      const mux = new LogStreamMultiplexer({
        blockMs: 80,
        createBlockingClient: () =>
          new Redis(redisUrl!, { maxRetriesPerRequest: 1 }),
        redis,
      });

      const viewerA1: StreamEvent[] = [];
      const viewerA2: StreamEvent[] = [];
      const viewerAResume: StreamEvent[] = [];
      const viewerB1: StreamEvent[] = [];

      const unsubA1 = mux.subscribe(keyA, {
        onEvent: (event) => viewerA1.push(event),
      });
      const unsubA2 = mux.subscribe(keyA, {
        onEvent: (event) => viewerA2.push(event),
      });
      const unsubAResume = mux.subscribe(keyA, {
        lastEventId: id1,
        onEvent: (event) => viewerAResume.push(event),
      });
      const unsubB1 = mux.subscribe(keyB, {
        onEvent: (event) => viewerB1.push(event),
      });

      // Wait until initial catch-up delivers historical lines on jobA.
      await waitUntil(
        () =>
          viewerA1.length === 2 &&
          viewerA2.length === 2 &&
          viewerAResume.length === 1,
      );

      // Append live lines to both jobA and jobB while all 4 viewers are connected.
      await addLog(keyA, 3, "line-3\n");
      await addLog(keyB, 1, "b-line-1\n");
      await markLogStreamDone(redis, {
        attempt: 1,
        jobId: jobA,
        status: "SUCCEEDED",
      });
      await markLogStreamDone(redis, {
        attempt: 1,
        jobId: jobB,
        status: "FAILED",
      });

      await waitUntil(
        () =>
          viewerA1.some((e) => e.done) &&
          viewerA2.some((e) => e.done) &&
          viewerAResume.some((e) => e.done) &&
          viewerB1.some((e) => e.done),
      );

      // Exactly ONE blocking Redis connection served all 4 viewers across 2 streams!
      expect(mux.stats.blockingConnectionsCreated).toBe(1);

      expect(textOf(viewerA1)).toEqual([
        "line-1\n",
        "line-2\n",
        "line-3\n",
        "DONE:SUCCEEDED",
      ]);
      expect(textOf(viewerA2)).toEqual([
        "line-1\n",
        "line-2\n",
        "line-3\n",
        "DONE:SUCCEEDED",
      ]);
      // Resumed viewer skipped line-1 and saw line-2, line-3, DONE without duplicates.
      expect(textOf(viewerAResume)).toEqual([
        "line-2\n",
        "line-3\n",
        "DONE:SUCCEEDED",
      ]);
      expect(textOf(viewerB1)).toEqual(["b-line-1\n", "DONE:FAILED"]);

      // Wait for idle blocking loop to wind down cleanly when all subscribers are done.
      await waitUntil(
        () => mux.stats.activeChannels === 0 && !mux.stats.hasBlockingClient,
      );

      unsubA1();
      unsubA2();
      unsubAResume();
      unsubB1();
      mux.close();
    });

    test("serves already-completed streams from catch-up without leaking channels", async () => {
      const jobId = Bun.randomUUIDv7();
      const key = logStreamKey(jobId, 1);
      createdKeys.push(key);

      await addLog(key, 1, "completed-line\n");
      await markLogStreamDone(redis, { attempt: 1, jobId, status: "SUCCEEDED" });

      const mux = new LogStreamMultiplexer({
        blockMs: 50,
        createBlockingClient: () =>
          new Redis(redisUrl!, { maxRetriesPerRequest: 1 }),
        redis,
      });

      const received: StreamEvent[] = [];
      mux.subscribe(key, {
        onEvent: (event) => received.push(event),
      });

      await waitUntil(() => received.some((e) => e.done));
      expect(
        received.map((e) => (e.done ? `DONE:${e.status}` : e.record.data)),
      ).toEqual(["completed-line\n", "DONE:SUCCEEDED"]);
      expect(mux.stats.activeChannels).toBe(0);
      expect(mux.stats.blockingConnectionsCreated).toBe(0);
      mux.close();
    });
  },
);

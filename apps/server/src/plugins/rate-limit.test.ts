import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import Elysia from "elysia";
import Redis from "ioredis";

import { createCorsPlugin } from "./cors";
import {
  classifyRateLimitBucket,
  createMemoryRateLimitStore,
  createRateLimitPlugin,
  createRedisRateLimitStore,
  type RateLimitLimits,
  type RateLimitStore,
} from "./rate-limit";

const TEST_LIMITS: RateLimitLimits = {
  api: 5,
  auth: 2,
  mutation: 3,
  trigger: 2,
  webhook: 4,
};

const buildApp = (options: {
  enabled?: boolean;
  keyPrefix?: string;
  limits?: RateLimitLimits;
  now?: () => number;
  onStoreError?: (error: unknown) => void;
  store: RateLimitStore;
  windowSeconds?: number;
}) =>
  new Elysia()
    .use(createCorsPlugin(["https://app.umbra.test"]))
    .use(
      createRateLimitPlugin({
        enabled: options.enabled,
        getClientKey: (request) =>
          request.headers.get("x-test-client") ?? "198.51.100.1",
        keyPrefix: options.keyPrefix ?? "umbra:rl:test",
        limits: options.limits ?? TEST_LIMITS,
        now: options.now,
        onStoreError: options.onStoreError,
        store: options.store,
        windowSeconds: options.windowSeconds ?? 10,
      }),
    )
    .get("/healthz", () => "ok")
    .get("/metrics", () => "metrics")
    .post("/webhooks/github", () => ({ ok: true }))
    .post("/v1/auth/sign-in/email", () => ({ ok: true }))
    .get("/v1/auth/get-session", () => ({ session: null }))
    .post("/v1/projects/:projectId/pipelines", () => ({ ok: true }))
    .post("/v1/projects", () => ({ ok: true }))
    .get("/v1/projects", () => []);

describe("classifyRateLimitBucket", () => {
  test("classifies exempt, webhook, auth, trigger, mutation, and api routes accurately", () => {
    expect(classifyRateLimitBucket("OPTIONS", "/v1/auth/sign-in/email")).toBeNull();
    expect(classifyRateLimitBucket("GET", "/healthz")).toBeNull();
    expect(classifyRateLimitBucket("GET", "/metrics")).toBeNull();

    expect(classifyRateLimitBucket("POST", "/webhooks/github")).toBe("webhook");

    expect(classifyRateLimitBucket("POST", "/v1/auth/sign-in/email")).toBe("auth");
    expect(classifyRateLimitBucket("POST", "/v1/auth/sign-up/email")).toBe("auth");
    expect(classifyRateLimitBucket("GET", "/v1/auth/get-session")).toBe("api");

    expect(
      classifyRateLimitBucket("POST", "/v1/projects/proj-1/pipelines"),
    ).toBe("trigger");
    expect(
      classifyRateLimitBucket("POST", "/v1/pipelines/pipe-1/rerun"),
    ).toBe("trigger");
    expect(classifyRateLimitBucket("POST", "/v1/jobs/job-1/rerun")).toBe("trigger");
    expect(
      classifyRateLimitBucket("POST", "/v1/notifications/channels/ch-1/test"),
    ).toBe("trigger");

    expect(classifyRateLimitBucket("POST", "/v1/projects")).toBe("mutation");
    expect(classifyRateLimitBucket("PUT", "/v1/projects/p1/secrets/KEY")).toBe(
      "mutation",
    );
    expect(classifyRateLimitBucket("DELETE", "/v1/notifications/channels/c1")).toBe(
      "mutation",
    );

    expect(classifyRateLimitBucket("GET", "/v1/projects")).toBe("api");
    expect(classifyRateLimitBucket("GET", "/v1/jobs/j1/logs/stream")).toBe("api");
    expect(classifyRateLimitBucket("GET", "/")).toBe("api");
  });
});

describe("createRateLimitPlugin", () => {
  test("enforces sliding-window limits per bucket and client, preserves CORS on 429, and recovers after window expiry", async () => {
    let clock = 1_700_000_000_000;
    const app = buildApp({
      now: () => clock,
      store: createMemoryRateLimitStore(),
      windowSeconds: 10,
    });

    const postAuth = (client = "203.0.113.10") =>
      app.handle(
        new Request("http://localhost:3000/v1/auth/sign-in/email", {
          headers: {
            origin: "https://app.umbra.test",
            "x-test-client": client,
          },
          method: "POST",
        }),
      );

    // 1st and 2nd auth requests succeed with standard headers.
    const r1 = await postAuth();
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-ratelimit-limit")).toBe("2");
    expect(r1.headers.get("x-ratelimit-remaining")).toBe("1");
    expect(r1.headers.get("x-ratelimit-policy")).toBe("2;w=10");

    clock += 2000;
    const r2 = await postAuth();
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-ratelimit-remaining")).toBe("0");

    // 3rd auth request within window is rejected with 429, Retry-After, and CORS headers intact.
    clock += 1000;
    const r3 = await postAuth();
    expect(r3.status).toBe(429);
    expect(r3.headers.get("retry-after")).toBe("7");
    expect(r3.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(r3.headers.get("access-control-allow-origin")).toBe(
      "https://app.umbra.test",
    );
    expect(r3.headers.get("access-control-allow-credentials")).toBe("true");
    expect(await r3.json()).toEqual({
      detail: "Too many requests. Please try again later.",
      retryAfterSeconds: 7,
      status: 429,
    });

    // Another client IP is unaffected.
    const otherClient = await postAuth("203.0.113.99");
    expect(otherClient.status).toBe(200);

    // Another bucket (GET /v1/auth/get-session -> api) for the same IP is unaffected.
    const sessionGet = await app.handle(
      new Request("http://localhost:3000/v1/auth/get-session", {
        headers: { "x-test-client": "203.0.113.10" },
      }),
    );
    expect(sessionGet.status).toBe(200);

    // Exempt healthz/metrics stay unlimited.
    for (let i = 0; i < 6; i += 1) {
      const health = await app.handle(
        new Request("http://localhost:3000/healthz", {
          headers: { "x-test-client": "203.0.113.10" },
        }),
      );
      expect(health.status).toBe(200);
    }

    // Advancing past the 1st request's 10s window frees a slot (rejected r3 did not extend the window).
    clock = 1_700_000_010_001;
    const r4 = await postAuth();
    expect(r4.status).toBe(200);
    expect(r4.headers.get("x-ratelimit-remaining")).toBe("0");
  });

  test("fails open on transient store errors and respects enabled: false", async () => {
    const reported: unknown[] = [];
    const failingStore: RateLimitStore = {
      consume: () => Promise.reject(new Error("Redis connection refused")),
    };
    const app = buildApp({
      onStoreError: (err) => {
        reported.push(err);
      },
      store: failingStore,
    });

    const response = await app.handle(
      new Request("http://localhost:3000/v1/auth/sign-in/email", {
        method: "POST",
      }),
    );
    expect(response.status).toBe(200);
    expect(reported).toHaveLength(1);

    const disabledApp = buildApp({
      enabled: false,
      limits: { api: 1, auth: 1, mutation: 1, trigger: 1, webhook: 1 },
      store: createMemoryRateLimitStore(),
    });
    for (let i = 0; i < 4; i += 1) {
      const res = await disabledApp.handle(
        new Request("http://localhost:3000/v1/auth/sign-in/email", {
          method: "POST",
        }),
      );
      expect(res.status).toBe(200);
    }
  });
});

const redisUrl = process.env.TEST_REDIS_URL;

describe.skipIf(!redisUrl)(
  "createRedisRateLimitStore against real Redis",
  () => {
    let redis: Redis;
    const keyPrefix = `umbra:rl:test:${Bun.randomUUIDv7()}`;

    beforeAll(() => {
      redis = new Redis(redisUrl!, {
        commandTimeout: 2000,
        maxRetriesPerRequest: 1,
      });
    });

    afterAll(async () => {
      const keys = await redis.keys(`${keyPrefix}:*`);
      if (keys.length > 0) {
        await redis.del(...keys);
      }
      await redis.quit();
    });

    test("enforces atomic sliding-window limits under concurrent bursts and recovers after expiry", async () => {
      const app = buildApp({
        keyPrefix,
        limits: { api: 10, auth: 3, mutation: 3, trigger: 2, webhook: 3 },
        store: createRedisRateLimitStore(redis),
        windowSeconds: 1,
      });

      const burst = await Promise.all(
        Array.from({ length: 5 }, () =>
          app.handle(
            new Request("http://localhost:3000/webhooks/github", {
              headers: { "x-test-client": "198.51.100.77" },
              method: "POST",
            }),
          ),
        ),
      );

      const statuses = burst.map((res) => res.status).toSorted((a, b) => a - b);
      expect(statuses).toEqual([200, 200, 200, 429, 429]);

      const blocked = burst.find((res) => res.status === 429)!;
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(
        1,
      );

      // Wait for the 1-second sliding window to expire and confirm recovery.
      await Bun.sleep(1100);
      const recovered = await app.handle(
        new Request("http://localhost:3000/webhooks/github", {
          headers: { "x-test-client": "198.51.100.77" },
          method: "POST",
        }),
      );
      expect(recovered.status).toBe(200);
      expect(recovered.headers.get("x-ratelimit-remaining")).toBe("2");
    });
  },
);

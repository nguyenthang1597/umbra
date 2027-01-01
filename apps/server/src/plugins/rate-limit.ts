import { Elysia } from "elysia";

import { CLIENT_IP_HEADER } from "./client-ip";

export type RateLimitBucket =
  | "api"
  | "auth"
  | "mutation"
  | "trigger"
  | "webhook";

export type RateLimitLimits = Record<RateLimitBucket, number>;

export interface RateLimitDecision {
  allowed: boolean;
  count: number;
  resetAfterMs: number;
}

export interface RateLimitStore {
  consume: (input: {
    key: string;
    limit: number;
    nowMs: number;
    windowMs: number;
  }) => Promise<RateLimitDecision>;
}

export interface RedisEvalClient {
  eval: (
    script: string,
    numkeys: number,
    ...args: string[]
  ) => Promise<unknown>;
}

export interface RateLimitPluginOptions {
  enabled?: boolean;
  getClientKey?: (request: Request) => string;
  keyPrefix?: string;
  limits: RateLimitLimits;
  now?: () => number;
  onStoreError?: (error: unknown) => void;
  store: RateLimitStore;
  windowSeconds: number;
}

export const DEFAULT_RATE_LIMITS: RateLimitLimits = {
  api: 300,
  auth: 30,
  mutation: 60,
  trigger: 30,
  webhook: 120,
};

const TRIGGER_PATTERNS = [
  /^\/v1\/projects\/[^/]+\/pipelines$/,
  /^\/v1\/pipelines\/[^/]+\/rerun$/,
  /^\/v1\/jobs\/[^/]+\/rerun$/,
  /^\/v1\/notifications\/channels\/[^/]+\/test$/,
];

const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

redis.call("ZREMRANGEBYSCORE", key, "-inf", now - window_ms)
local count = redis.call("ZCARD", key)

if count >= limit then
  local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
  local retry_ms = window_ms
  if oldest[2] ~= nil then
    retry_ms = math.max(1, (tonumber(oldest[2]) + window_ms) - now)
  end
  return {0, count, retry_ms}
end

redis.call("ZADD", key, now, member)
redis.call("PEXPIRE", key, window_ms)
return {1, count + 1, window_ms}
`;

const isReadMethod = (method: string) => method === "GET" || method === "HEAD";

/**
 * Classifies an incoming HTTP request into a rate-limit bucket, or returns
 * `null` for exempt endpoints (CORS preflight, `/healthz`, `/metrics`).
 */
export const classifyRateLimitBucket = (
  method: string,
  pathname: string,
): RateLimitBucket | null => {
  const upperMethod = method.toUpperCase();
  if (upperMethod === "OPTIONS") {
    return null;
  }
  if (pathname === "/healthz" || pathname === "/metrics") {
    return null;
  }
  if (pathname === "/webhooks/github" && upperMethod === "POST") {
    return "webhook";
  }
  if (pathname === "/v1/auth" || pathname.startsWith("/v1/auth/")) {
    return isReadMethod(upperMethod) ? "api" : "auth";
  }
  if (
    upperMethod === "POST" &&
    TRIGGER_PATTERNS.some((pattern) => pattern.test(pathname))
  ) {
    return "trigger";
  }
  if (pathname === "/v1" || pathname.startsWith("/v1/")) {
    return isReadMethod(upperMethod) ? "api" : "mutation";
  }
  return "api";
};

/**
 * Atomic Redis sorted-set sliding-window rate-limit store suitable for
 * horizontally scaled control-plane replicas.
 */
export const createRedisRateLimitStore = (
  redis: RedisEvalClient,
): RateLimitStore => ({
  consume: async ({ key, limit, nowMs, windowMs }) => {
    const member = `${nowMs}:${Bun.randomUUIDv7()}`;
    const raw = (await redis.eval(
      SLIDING_WINDOW_LUA,
      1,
      key,
      String(nowMs),
      String(windowMs),
      String(limit),
      member,
    )) as [number | string, number | string, number | string];

    return {
      allowed: Number(raw[0]) === 1,
      count: Number(raw[1]),
      resetAfterMs: Math.max(1, Number(raw[2])),
    };
  },
});

/** In-memory sliding-window store intended for deterministic unit tests. */
export const createMemoryRateLimitStore = (): RateLimitStore => {
  const buckets = new Map<string, number[]>();

  return {
    consume: ({ key, limit, nowMs, windowMs }) => {
      const cutoff = nowMs - windowMs;
      const entries = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);

      if (entries.length >= limit) {
        const oldest = entries[0] ?? nowMs;
        buckets.set(key, entries);
        return Promise.resolve({
          allowed: false,
          count: entries.length,
          resetAfterMs: Math.max(1, oldest + windowMs - nowMs),
        });
      }

      entries.push(nowMs);
      buckets.set(key, entries);
      return Promise.resolve({
        allowed: true,
        count: entries.length,
        resetAfterMs: windowMs,
      });
    },
  };
};

const defaultClientKey = (request: Request): string =>
  request.headers.get(CLIENT_IP_HEADER)?.trim() || "unknown";

const copyExistingHeaders = (
  existing: Record<string, string | number | string[] | undefined>,
  target: Headers,
) => {
  for (const [name, value] of Object.entries(existing)) {
    if (value === undefined || target.has(name)) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        target.append(name, item);
      }
    } else {
      target.set(name, String(value));
    }
  }
};

/**
 * Sliding-window HTTP rate limiter. Mount after `createCorsPlugin` and
 * `clientIp` so CORS headers are preserved on 429 responses and client IPs
 * cannot be spoofed via untrusted proxy headers.
 *
 * Fails open on transient store errors to avoid turning Redis blips into full
 * API/webhook outages.
 */
export const createRateLimitPlugin = (options: RateLimitPluginOptions) => {
  const enabled = options.enabled ?? true;
  const keyPrefix = options.keyPrefix ?? "umbra:rl";
  const windowMs = options.windowSeconds * 1000;
  const getClientKey = options.getClientKey ?? defaultClientKey;
  const now = options.now ?? (() => Date.now());

  return new Elysia({ name: "rate-limit" }).onRequest(
    async ({ request, set }) => {
      if (!enabled) {
        return;
      }

      const { pathname } = new URL(request.url);
      const bucket = classifyRateLimitBucket(request.method, pathname);
      if (!bucket) {
        return;
      }

      const limit = options.limits[bucket];
      const nowMs = now();
      const clientKey = getClientKey(request);
      const storeKey = `${keyPrefix}:${bucket}:${clientKey}`;

      let decision: RateLimitDecision;
      try {
        decision = await options.store.consume({
          key: storeKey,
          limit,
          nowMs,
          windowMs,
        });
      } catch (error) {
        options.onStoreError?.(error);
        return;
      }

      const remaining = Math.max(0, limit - decision.count);
      const resetEpochSeconds = Math.ceil(
        (nowMs + decision.resetAfterMs) / 1000,
      );
      const policy = `${limit};w=${options.windowSeconds}`;

      set.headers["x-ratelimit-limit"] = String(limit);
      set.headers["x-ratelimit-remaining"] = String(remaining);
      set.headers["x-ratelimit-reset"] = String(resetEpochSeconds);
      set.headers["x-ratelimit-policy"] = policy;

      if (!decision.allowed) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil(decision.resetAfterMs / 1000),
        );
        const headers = new Headers({
          "retry-after": String(retryAfterSeconds),
          "x-ratelimit-limit": String(limit),
          "x-ratelimit-policy": policy,
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(resetEpochSeconds),
        });
        copyExistingHeaders(set.headers, headers);

        return Response.json(
          {
            detail: "Too many requests. Please try again later.",
            retryAfterSeconds,
            status: 429,
          },
          { headers, status: 429 },
        );
      }
    },
  );
};

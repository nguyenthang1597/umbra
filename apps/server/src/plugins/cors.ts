import { Elysia } from "elysia";

const ALLOWED_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const DEFAULT_ALLOWED_HEADERS = "Content-Type, Authorization, Last-Event-ID";
const EXPOSED_HEADERS =
  "Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-RateLimit-Policy";

/**
 * Strict allowlisted CORS plugin for browser clients communicating with the
 * control-plane API across origins or ports (e.g., localhost:5173 -> :3000).
 */
export const createCorsPlugin = (trustedOrigins: Iterable<string>) => {
  const allowed = new Set(trustedOrigins);

  return new Elysia({ name: "cors" }).onRequest(({ request, set }) => {
    const origin = request.headers.get("origin");
    if (!origin || !allowed.has(origin)) {
      return;
    }

    if (request.method === "OPTIONS") {
      const requestedHeaders = request.headers.get(
        "access-control-request-headers",
      );
      return new Response(null, {
        headers: {
          "access-control-allow-credentials": "true",
          "access-control-allow-headers":
            requestedHeaders || DEFAULT_ALLOWED_HEADERS,
          "access-control-allow-methods": ALLOWED_METHODS,
          "access-control-allow-origin": origin,
          "access-control-max-age": "600",
          vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
        },
        status: 204,
      });
    }

    set.headers["access-control-allow-origin"] = origin;
    set.headers["access-control-allow-credentials"] = "true";
    set.headers["access-control-expose-headers"] = EXPOSED_HEADERS;
    set.headers.vary = "Origin";
  });
};

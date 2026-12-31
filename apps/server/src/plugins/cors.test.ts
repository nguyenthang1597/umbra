import { describe, expect, test } from "bun:test";
import Elysia from "elysia";

import { UnauthorizedError } from "../libs/errors";
import { createCorsPlugin } from "./cors";

const buildTestApp = () => {
  const mountedAuth = new Elysia({ prefix: "/auth" }).mount(() =>
    Response.json(
      { session: null },
      {
        headers: {
          "set-cookie": "umbra.session_token=abc; Path=/; HttpOnly",
        },
      },
    ),
  );

  return new Elysia()
    .use(createCorsPlugin(["http://localhost:5173", "https://app.umbra.test"]))
    .use(
      new Elysia({ prefix: "/v1" })
        .use(mountedAuth)
        .get("/projects", () => [{ id: "p1" }])
        .get("/protected", () => {
          throw new UnauthorizedError();
        })
        .get(
          "/logs",
          () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue("event: done\ndata: {}\n\n");
                  controller.close();
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            ),
        ),
    );
};

describe("createCorsPlugin", () => {
  test("answers preflight OPTIONS for trusted origins", async () => {
    const app = buildTestApp();
    const response = await app.handle(
      new Request("http://localhost:3000/v1/auth/sign-in/email", {
        headers: {
          "access-control-request-headers": "content-type, last-event-id",
          "access-control-request-method": "POST",
          origin: "http://localhost:5173",
        },
        method: "OPTIONS",
      }),
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:5173",
    );
    expect(response.headers.get("access-control-allow-credentials")).toBe(
      "true",
    );
    expect(response.headers.get("access-control-allow-headers")).toBe(
      "content-type, last-event-id",
    );
  });

  test("attaches CORS headers to mounted auth, JSON, SSE, and error responses", async () => {
    const app = buildTestApp();

    for (const [path, expectedStatus] of [
      ["/v1/auth/get-session", 200],
      ["/v1/projects", 200],
      ["/v1/protected", 401],
      ["/v1/logs", 200],
    ] as const) {
      const response = await app.handle(
        new Request(`http://localhost:3000${path}`, {
          headers: { origin: "https://app.umbra.test" },
        }),
      );
      expect(response.status).toBe(expectedStatus);
      expect(response.headers.get("access-control-allow-origin")).toBe(
        "https://app.umbra.test",
      );
      expect(response.headers.get("access-control-allow-credentials")).toBe(
        "true",
      );
    }
  });

  test("omits CORS headers for untrusted origins", async () => {
    const app = buildTestApp();
    const response = await app.handle(
      new Request("http://localhost:3000/v1/projects", {
        headers: { origin: "https://evil.example" },
      }),
    );

    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
  });
});

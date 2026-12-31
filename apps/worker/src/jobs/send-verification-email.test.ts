import { createLogger } from "@libs/logger";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createSendVerificationEmailJobProcessor } from "./send-verification-email";

describe("send verification email processor", () => {
  const sent: { auth: string | null; body: Record<string, unknown> }[] = [];
  let server: ReturnType<typeof Bun.serve>;
  const logger = createLogger({
    env: "development",
    level: "silent",
    namespace: "test",
    pretty: false,
  });

  beforeAll(() => {
    server = Bun.serve({
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (request.method === "POST" && pathname === "/emails") {
          sent.push({
            auth: request.headers.get("authorization"),
            body: (await request.json()) as Record<string, unknown>,
          });
          return Response.json({ id: "email-1" });
        }
        return new Response("not found", { status: 404 });
      },
      port: 0,
    });
  });

  afterAll(() => {
    server.stop(true);
  });

  test("delivers recipient email and verification link via configured provider", async () => {
    const process = createSendVerificationEmailJobProcessor(logger, {
      email: {
        apiKey: "re_test_key",
        apiUrl: `http://127.0.0.1:${server.port}`,
        from: "Umbra <noreply@umbra.test>",
      },
      env: "production",
    });

    await process({
      email: "alice@example.com",
      name: "Alice",
      url: "https://umbra.test/verify?token=abc",
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.auth).toBe("Bearer re_test_key");
    expect(sent[0]!.body).toMatchObject({
      from: "Umbra <noreply@umbra.test>",
      subject: "Verify your Umbra email",
      to: ["alice@example.com"],
    });
    expect(String(sent[0]!.body.text)).toContain(
      "https://umbra.test/verify?token=abc",
    );
  });

  test("skips in development and fails in production when unconfigured", async () => {
    const dev = createSendVerificationEmailJobProcessor(logger, {
      env: "development",
    });
    await expect(
      dev({
        email: "bob@example.com",
        name: "Bob",
        url: "https://umbra.test/verify?token=xyz",
      }),
    ).resolves.toBeUndefined();

    const prod = createSendVerificationEmailJobProcessor(logger, {
      env: "production",
    });
    await expect(
      prod({
        email: "bob@example.com",
        name: "Bob",
        url: "https://umbra.test/verify?token=xyz",
      }),
    ).rejects.toThrow("Email delivery is not configured");
  });
});

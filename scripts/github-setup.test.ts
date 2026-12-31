import { describe, expect, test } from "bun:test";

import {
  buildGitHubAppManifest,
  formatPemForEnv,
  parseSmeeDataEvent,
  upsertEnvFile,
} from "./lib/github-setup";

describe("github local setup helpers", () => {
  test("builds manifest with required Umbra permissions, events, and OAuth install", () => {
    const manifest = buildGitHubAppManifest({
      appName: "umbra-ci-local-abc123",
      callbackUrl: "http://localhost:3000/v1/github/callback",
      homeUrl: "http://localhost:5173",
      redirectUrl: "http://localhost:3456/callback",
      webhookUrl: "https://smee.io/test-channel",
    });

    expect(manifest.name).toBe("umbra-ci-local-abc123");
    expect(manifest.callback_urls).toEqual([
      "http://localhost:3000/v1/github/callback",
    ]);
    expect(manifest.request_oauth_on_install).toBe(true);
    expect(manifest.public).toBe(false);
    expect(manifest.hook_attributes).toEqual({
      active: true,
      url: "https://smee.io/test-channel",
    });
    expect(manifest.default_permissions).toEqual({
      checks: "write",
      contents: "read",
      members: "read",
      metadata: "read",
      pull_requests: "read",
    });
    expect(manifest.default_events).toEqual(["push", "pull_request"]);
  });

  test("formats multiline PEM keys into single-line escaped env values", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\r\nABC\nDEF\n-----END RSA PRIVATE KEY-----\n";
    expect(formatPemForEnv(pem)).toBe(
      String.raw`-----BEGIN RSA PRIVATE KEY-----\nABC\nDEF\n-----END RSA PRIVATE KEY-----`,
    );
  });

  test("upserts env keys in-place without disturbing unrelated entries", () => {
    const initial = [
      "# Core",
      "DATABASE_URL=postgres://localhost/umbra",
      "GITHUB_APP_ID=",
      "GITHUB_APP_SLUG=",
      "",
    ].join("\n");

    const updated = upsertEnvFile(initial, {
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: String.raw`-----BEGIN KEY-----\nabc\n-----END KEY-----`,
      GITHUB_APP_SLUG: "umbra-local",
    });

    expect(updated).toContain("DATABASE_URL=postgres://localhost/umbra");
    expect(updated).toContain("GITHUB_APP_ID=12345");
    expect(updated).toContain("GITHUB_APP_SLUG=umbra-local");
    expect(updated).toContain(
      String.raw`GITHUB_APP_PRIVATE_KEY="-----BEGIN KEY-----\nabc\n-----END KEY-----"`,
    );
  });

  test("parses smee.io webhook payload and skips control events", () => {
    expect(parseSmeeDataEvent("{}")).toBeNull();
    expect(parseSmeeDataEvent("not-json")).toBeNull();

    const parsed = parseSmeeDataEvent(
      JSON.stringify({
        body: { action: "opened", number: 42 },
        "content-type": "application/json",
        "x-github-delivery": "deliv-1",
        "x-github-event": "pull_request",
        "x-hub-signature-256": "sha256=deadbeef",
      }),
    );

    expect(parsed).toEqual({
      body: '{"action":"opened","number":42}',
      deliveryId: "deliv-1",
      eventName: "pull_request",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": "deliv-1",
        "x-github-event": "pull_request",
        "x-hub-signature-256": "sha256=deadbeef",
      },
    });
  });
});

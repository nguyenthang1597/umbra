import { describe, expect, test } from "bun:test";

import { scrubAuditMetadata } from "./audit";
import {
  formatNotificationBody,
  isBlockedIp,
  postWebhookSafely,
  signWebhookPayload,
  validateWebhookUrlSyntax,
} from "./notifications";

describe("notification SSRF & formatting", () => {
  test("blocks private, loopback, link-local, and IMDS IPs", () => {
    for (const ip of [
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "::",
      "fe80::1",
      "fd00::1",
      "::ffff:127.0.0.1",
    ]) {
      expect(isBlockedIp(ip)).toBe(true);
    }

    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) {
      expect(isBlockedIp(ip)).toBe(false);
    }
  });

  test("validates webhook URL schemes and private hostnames", () => {
    expect(
      validateWebhookUrlSyntax("https://hooks.slack.com/services/T/B/X").ok,
    ).toBe(true);
    expect(
      validateWebhookUrlSyntax("http://hooks.slack.com/services/T/B/X").ok,
    ).toBe(false);
    expect(validateWebhookUrlSyntax("https://localhost/hook").ok).toBe(false);
    expect(validateWebhookUrlSyntax("https://169.254.169.254/latest").ok).toBe(
      false,
    );
    expect(
      validateWebhookUrlSyntax("http://127.0.0.1:4000/hook", {
        allowPrivate: true,
      }).ok,
    ).toBe(true);
  });

  test("signs webhook payloads with HMAC-SHA256", () => {
    const sig = signWebhookPayload("my-secret", '{"hello":"world"}');
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(sig).toBe(signWebhookPayload("my-secret", '{"hello":"world"}'));
    expect(sig).not.toBe(signWebhookPayload("other", '{"hello":"world"}'));
  });

  test("formats webhook, Slack, and Discord notification payloads", () => {
    const payload = {
      commitSha: "abcdef1234567890",
      error: "step test failed",
      pipelineId: "pipe-1",
      projectId: "proj-1",
      projectName: "umbra",
      ref: "refs/heads/main",
      status: "FAILED",
      triggerType: "push",
    };

    const webhook = formatNotificationBody(
      "webhook",
      "pipeline.failed",
      "del-1",
      payload,
      "https://ci.example.com/",
    );
    expect(webhook).toMatchObject({
      deliveryId: "del-1",
      detailsUrl: "https://ci.example.com/pipelines/pipe-1",
      event: "pipeline.failed",
    });

    const slack = formatNotificationBody(
      "slack",
      "pipeline.failed",
      "del-1",
      payload,
      "https://ci.example.com",
    );
    expect(String(slack.text)).toContain("umbra");
    expect(Array.isArray(slack.blocks)).toBe(true);

    const discord = formatNotificationBody(
      "discord",
      "pipeline.recovered",
      "del-2",
      { ...payload, error: null, status: "SUCCEEDED" },
      "https://ci.example.com",
    );
    const embeds = discord.embeds as { title: string; url: string }[];
    expect(embeds[0]?.title).toBe("Pipeline recovered");
    expect(embeds[0]?.url).toBe("https://ci.example.com/pipelines/pipe-1");
  });

  test("postWebhookSafely blocks HTTP redirects and passes redirect: manual", async () => {
    let seenRedirectMode: RequestRedirect | undefined;
    const redirectFetch = ((
      _url: string | URL | Request,
      init?: RequestInit,
    ) => {
      seenRedirectMode = init?.redirect;
      return Promise.resolve(
        new Response(null, {
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
          status: 302,
        }),
      );
    }) as typeof fetch;

    const blocked = await postWebhookSafely({
      allowPrivate: true,
      body: '{"ok":true}',
      fetchImpl: redirectFetch,
      headers: { "content-type": "application/json" },
      url: "http://127.0.0.1:4100/hook",
    });
    expect(seenRedirectMode).toBe("manual");
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.statusCode).toBe(302);
      expect(blocked.error).toContain("redirect");
    }

    const okFetch = (() =>
      Promise.resolve(new Response("ok", { status: 200 }))) as unknown as typeof fetch;
    const delivered = await postWebhookSafely({
      allowPrivate: true,
      body: '{"ok":true}',
      fetchImpl: okFetch,
      headers: { "content-type": "application/json" },
      url: "http://127.0.0.1:4100/hook",
    });
    expect(delivered).toEqual({ ok: true, statusCode: 200 });
  });
});

describe("scrubAuditMetadata", () => {
  test("strips secret and credential keys from audit metadata", () => {
    expect(
      scrubAuditMetadata({
        authorization: "Bearer xyz",
        key: "NPM_TOKEN",
        password: "nope",
        projectName: "umbra",
        secret: "raw",
        token: "umbra_reg_123",
        value: "sensitive",
      }),
    ).toEqual({
      key: "NPM_TOKEN",
      projectName: "umbra",
    });
  });
});

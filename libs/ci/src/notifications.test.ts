import type { AddressInfo } from "node:net";

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";

import { scrubAuditMetadata } from "./audit";
import {
  formatNotificationBody,
  isBlockedIp,
  postWebhookSafely,
  signWebhookPayload,
  validateWebhookUrl,
  validateWebhookUrlSyntax,
} from "./notifications";

const loopbackLookup = () =>
  Promise.resolve([{ address: "127.0.0.1", family: 4 }]);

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

  test("postWebhookSafely pins validated DNS IP on the real socket without a second lookup and blocks 3xx redirects", async () => {
    const received: { body: string; host: string | undefined; path: string | undefined }[] = [];
    const server = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({
          body: Buffer.concat(chunks).toString("utf8"),
          host: req.headers.host,
          path: req.url,
        });
        if (req.url === "/redirect") {
          res.writeHead(302, {
            location: "http://169.254.169.254/latest/meta-data/",
          });
          res.end();
          return;
        }
        res.writeHead(202);
        res.end("accepted");
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;

    try {
      // Simulate DNS returning 127.0.0.1 for a non-existent domain that OS DNS cannot resolve.
      // Because the socket dials the pinned IP directly, OS DNS is never consulted AND Host preserves the domain!
      let lookupCalls = 0;
      const lookupImpl = () => {
        lookupCalls += 1;
        return Promise.resolve([{ address: "127.0.0.1", family: 4 }]);
      };

      const ok = await postWebhookSafely({
        allowPrivate: true,
        body: '{"event":"pipeline.failed"}',
        headers: {
          "content-type": "application/json",
          "x-umbra-event": "pipeline.failed",
        },
        lookupImpl,
        url: `http://webhook.umbra.invalid:${port}/hook?from=test`,
      });
      expect(ok).toEqual({ ok: true, statusCode: 202 });
      expect(lookupCalls).toBe(1);
      expect(received[0]).toEqual({
        body: '{"event":"pipeline.failed"}',
        host: `webhook.umbra.invalid:${port}`,
        path: "/hook?from=test",
      });

      // Real HTTP 302 from the pinned socket is blocked and never followed.
      const redirected = await postWebhookSafely({
        allowPrivate: true,
        body: '{"event":"pipeline.failed"}',
        headers: { "content-type": "application/json" },
        lookupImpl,
        url: `http://webhook.umbra.invalid:${port}/redirect`,
      });
      expect(redirected.ok).toBe(false);
      if (!redirected.ok) {
        expect(redirected.statusCode).toBe(302);
        expect(redirected.error).toContain("redirect");
      }

      // With allowPrivate: false, DNS resolving to a private/IMDS IP is blocked before any socket opens.
      const blockedRebind = await validateWebhookUrl(
        "https://rebind.umbra.invalid/hook",
        {
          lookupImpl: () =>
            Promise.resolve([
              { address: "93.184.216.34", family: 4 },
              { address: "169.254.169.254", family: 4 },
            ]),
        },
      );
      expect(blockedRebind.ok).toBe(false);

      // With allowPrivate: false and public DNS result, returns the pinned IP.
      const allowedPublic = await validateWebhookUrl(
        "https://hooks.umbra.invalid/hook",
        {
          lookupImpl: () =>
            Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
        },
      );
      expect(allowedPublic).toMatchObject({
        ok: true,
        pinnedAddress: { address: "93.184.216.34", family: 4 },
      });
    } finally {
      server.close();
    }
  });

  test("postWebhookSafely preserves TLS SNI and verifies certificate hostname when dialing a pinned IP", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "umbra-tls-test-"));
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    const generated = Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=webhook.umbra.invalid",
      "-addext",
      "subjectAltName=DNS:webhook.umbra.invalid",
    ]);
    expect(generated.exitCode).toBe(0);

    const key = readFileSync(keyPath);
    const cert = readFileSync(certPath);
    let seenSni: string | undefined;
    let seenHost: string | undefined;

    const tlsServer = createHttpsServer({ cert, key }, (req, res) => {
      const tlsSocket = req.socket as { servername?: string };
      seenSni = tlsSocket.servername;
      seenHost = req.headers.host;
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => {
      tlsServer.listen(0, "127.0.0.1", resolve);
    });
    const { port } = tlsServer.address() as AddressInfo;

    try {
      const ok = await postWebhookSafely({
        allowPrivate: true,
        body: '{"tls":true}',
        headers: { "content-type": "application/json" },
        lookupImpl: loopbackLookup,
        tlsCa: cert,
        url: `https://webhook.umbra.invalid:${port}/tls-hook`,
      });
      expect(ok).toEqual({ ok: true, statusCode: 200 });
      expect(seenSni).toBe("webhook.umbra.invalid");
      expect(seenHost).toBe(`webhook.umbra.invalid:${port}`);

      // Certificate SAN mismatch against a different hostname must fail verification.
      const mismatchError = await postWebhookSafely({
        allowPrivate: true,
        body: '{"tls":true}',
        headers: { "content-type": "application/json" },
        lookupImpl: loopbackLookup,
        tlsCa: cert,
        url: `https://wrong-host.umbra.invalid:${port}/tls-hook`,
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(mismatchError).not.toBeNull();
    } finally {
      tlsServer.close();
      rmSync(dir, { force: true, recursive: true });
    }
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

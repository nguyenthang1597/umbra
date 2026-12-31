// oxlint-disable max-lines max-lines-per-function no-magic-numbers
// End-to-end Phase 3 verification with a mock Connect runner against real
// PostgreSQL, Redis, SeaweedFS, apps/server, and apps/runner-gateway.
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-web";
import { sweepJobs } from "@libs/ci";
import { createDb, schema } from "@libs/database";
import {
  IsolationTier,
  JobOutcome,
  LeaseAction,
  Provider,
  RunnerService,
  TrustLevel,
} from "@libs/proto";
import { createObjectStore, logStreamKey } from "@libs/storage";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import Redis from "ioredis";
import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
const s3Endpoint = process.env.TEST_S3_ENDPOINT;

const random = () => Math.floor(Math.random() * 1_000_000_000);
const randomSha = () =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString("hex");

const INSTALLATION = random();
const REPOSITORY = random();
const WEBHOOK_SECRET = "webhook-secret-for-gateway-tests";
const ENCRYPTION_KEYS = `1:${Buffer.alloc(32, 9).toString("base64")}`;
const S3_BUCKET = `umbra-test-${random()}`;
const S3_ACCESS_KEY = process.env.TEST_S3_ACCESS_KEY_ID ?? "umbra-dev-key";
const S3_SECRET_KEY = process.env.TEST_S3_SECRET_ACCESS_KEY ?? "umbra-dev-secret";

const PIPELINE = JSON.stringify({
  jobs: {
    build: {
      artifacts: { paths: ["dist/**"] },
      runs_on: ["os:linux", "arch:amd64"],
      secrets: ["NPM_TOKEN"],
      steps: [{ image: "oven/bun:1", name: "compile", run: "bun test" }],
    },
  },
  version: 1,
});

interface SseEvent {
  id: string;
  event: string;
  data: unknown;
}

const readSseEvents = async (
  url: string,
  headers: Record<string, string>,
  options: { stopAfter?: number } = {},
) => {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers,
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: SseEvent[] = [];

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        if (!block.trim() || block.startsWith(":")) {
          continue;
        }
        let id = "";
        let event = "message";
        let dataRaw = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("id: ")) {
            id = line.slice(4);
          } else if (line.startsWith("event: ")) {
            event = line.slice(7);
          } else if (line.startsWith("data: ")) {
            dataRaw = line.slice(6);
          }
        }
        events.push({
          data: dataRaw ? JSON.parse(dataRaw) : undefined,
          event,
          id,
        });
        if (options.stopAfter && events.length >= options.stopAfter) {
          controller.abort();
          return events;
        }
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      throw error;
    }
  } finally {
    reader.releaseLock();
  }
  return events;
};

const connectCodeOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ConnectError);
    return (error as ConnectError).code;
  }
};

const waitHealthy = async (url: string) => {
  for (let tries = 0; tries < 100; tries += 1) {
    try {
      const response = await fetch(url);
      if (response.status < 500) {
        return;
      }
    } catch {
      // Server still starting.
    }
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${url}`);
};

describe.skipIf(!databaseUrl || !redisUrl || !s3Endpoint)(
  "runner gateway end to end",
  () => {
    const keys = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { format: "pem", type: "pkcs8" },
      publicKeyEncoding: { format: "pem", type: "spki" },
    });
    const cloneTokenRequests: unknown[] = [];
    let github: ReturnType<typeof Bun.serve>;
    let serverProc: ReturnType<typeof Bun.spawn>;
    let gatewayProc: ReturnType<typeof Bun.spawn>;
    let database: ReturnType<typeof createDb>;
    let redis: Redis;
    let store: ReturnType<typeof createObjectStore>;
    let serverBase: string;
    let gatewayBase: string;
    const organizations: string[] = [];

    const isAppJwt = (request: Request) => {
      const [header, payload, signature] = (
        request.headers.get("authorization")?.replace("Bearer ", "") ?? ""
      ).split(".");
      return createVerify("RSA-SHA256")
        .update(`${header}.${payload}`)
        .verify(keys.publicKey, signature ?? "", "base64url");
    };

    const fakeGitHub = async (request: Request) => {
      const { pathname } = new URL(request.url);
      const route = `${request.method} ${pathname}`;
      const bearer = request.headers.get("authorization");
      const needsApp =
        /^POST \/app\/|^GET \/app\/|\/installation$/.test(route) ||
        route.startsWith("POST /app/");
      if (needsApp && !isAppJwt(request)) {
        return new Response("bad jwt", { status: 401 });
      }
      if (route === "POST /login/oauth/access_token") {
        const { code } = (await request.json()) as { code: string };
        return Response.json({ access_token: `user-${code}` });
      }
      if (route === `GET /app/installations/${INSTALLATION}`) {
        return Response.json({
          account: { id: 1, login: "acme", type: "Organization" },
        });
      }
      if (route === "GET /user/memberships/orgs/acme") {
        const role = bearer === "Bearer user-admin" ? "admin" : "member";
        return Response.json({ role, state: "active" });
      }
      if (route.endsWith("/access_tokens")) {
        const body = await request.json();
        cloneTokenRequests.push(body);
        return Response.json({ token: "ghs_readonly_clone_token" });
      }
      if (route === "GET /repos/acme/app/installation") {
        return Response.json({ id: INSTALLATION });
      }
      if (route === "GET /repos/acme/app") {
        return Response.json({
          clone_url: "https://github.test/acme/app.git",
          default_branch: "main",
          full_name: "acme/app",
          id: REPOSITORY,
        });
      }
      if (route === "GET /repos/acme/app/commits/heads/main") {
        return new Response("a".repeat(40));
      }
      if (route === "GET /repos/acme/app/contents/.umbra/pipeline.yml") {
        return new Response(PIPELINE);
      }
      return new Response("not found", { status: 404 });
    };

    const httpClient = () => {
      let cookie = "";
      const address = `10.${random() % 255}.${random() % 255}.${random() % 255}`;
      const call = async (
        method: string,
        path: string,
        body?: unknown,
        headers: Record<string, string> = {},
      ) => {
        const payload =
          body === undefined || typeof body === "string"
            ? body
            : JSON.stringify(body);
        const response = await fetch(`${serverBase}${path}`, {
          body: payload,
          headers: {
            ...(payload ? { "content-type": "application/json" } : {}),
            cookie,
            origin: serverBase,
            "x-forwarded-for": address,
            ...headers,
          },
          method,
        });
        const cookies = response.headers
          .getSetCookie()
          .map((value) => value.split(";")[0]);
        if (cookies.length > 0) {
          cookie = cookies.join("; ");
        }
        const text = await response.text();
        const json =
          response.headers.get("content-type")?.includes("json") && text
            ? JSON.parse(text)
            : undefined;
        return { json, status: response.status, text };
      };
      return {
        call,
        getCookie: () => cookie,
      };
    };

    const signIn = async (platformRole?: string) => {
      const client = httpClient();
      const email = `gw-${Bun.randomUUIDv7()}@example.com`;
      const password = "password-123456";
      expect(
        (
          await client.call("POST", "/v1/auth/sign-up/email", {
            email,
            name: "Gateway Tester",
            password,
          })
        ).status,
      ).toBe(200);
      await database.client
        .update(schema.user)
        .set({ emailVerified: true, role: platformRole })
        .where(eq(schema.user.email, email));
      const session = await client.call("POST", "/v1/auth/sign-in/email", {
        email,
        password,
      });
      expect(session.status).toBe(200);
      return { ...client, userId: session.json.user.id as string };
    };

    const createRunnerClient = (token?: string) =>
      createClient(
        RunnerService,
        createConnectTransport({
          baseUrl: gatewayBase,
          interceptors: token
            ? [
                (next) => (req) => {
                  req.header.set("authorization", `Bearer ${token}`);
                  return next(req);
                },
              ]
            : [],
        }),
      );

    let owner: Awaited<ReturnType<typeof signIn>>;
    let outsider: Awaited<ReturnType<typeof signIn>>;
    let organizationId: string;
    let projectId: string;
    let runnerId: string;
    let runnerToken: string;

    beforeAll(async () => {
      database = createDb(databaseUrl!, {});
      await migrate(database.client, {
        migrationsFolder: `${import.meta.dir}/../../../libs/database/migrations`,
      });
      redis = new Redis(redisUrl!);
      store = createObjectStore({
        accessKeyId: S3_ACCESS_KEY,
        bucket: S3_BUCKET,
        endpoint: s3Endpoint!,
        publicEndpoint: s3Endpoint!,
        region: "us-east-1",
        secretAccessKey: S3_SECRET_KEY,
      });
      await store.ensureBucket();

      github = Bun.serve({ fetch: fakeGitHub, port: 0 });
      const githubUrl = `http://127.0.0.1:${github.port}`;
      const serverPort = 41_000 + (random() % 10_000);
      const gatewayPort = 51_000 + (random() % 10_000);
      serverBase = `http://localhost:${serverPort}`;
      gatewayBase = `http://127.0.0.1:${gatewayPort}`;

      const env = {
        ...process.env,
        BETTER_AUTH_URL: serverBase,
        DATABASE_URL: databaseUrl!,
        ENCRYPTION_KEYS,
        GITHUB_API_URL: githubUrl,
        GITHUB_APP_ID: "1",
        GITHUB_APP_PRIVATE_KEY: keys.privateKey,
        GITHUB_APP_SLUG: "umbra-gw-test",
        GITHUB_CLIENT_ID: "client",
        GITHUB_CLIENT_SECRET: "client-secret",
        GITHUB_URL: githubUrl,
        GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
        PORT: String(serverPort),
        REDIS_URL: redisUrl!,
        RUNNER_GATEWAY_PORT: String(gatewayPort),
        S3_ACCESS_KEY_ID: S3_ACCESS_KEY,
        S3_BUCKET,
        S3_ENDPOINT: s3Endpoint!,
        S3_PUBLIC_ENDPOINT: s3Endpoint!,
        S3_REGION: "us-east-1",
        S3_SECRET_ACCESS_KEY: S3_SECRET_KEY,
        SECRETS: "1:test-better-auth-secret-value-long-enough",
      };

      serverProc = Bun.spawn(["bun", "src/index.ts"], {
        cwd: `${import.meta.dir}/../../server`,
        env,
        stderr: "inherit",
        stdout: "ignore",
      });
      gatewayProc = Bun.spawn(["bun", "src/index.ts"], {
        cwd: `${import.meta.dir}/..`,
        env,
        stderr: "inherit",
        stdout: "ignore",
      });

      await Promise.all([
        waitHealthy(`${serverBase}/v1/openapi/json`),
        waitHealthy(`${gatewayBase}/healthz`),
      ]);

      owner = await signIn("admin");
      outsider = await signIn();

      const slug = `gw-org-${Bun.randomUUIDv7()}`;
      const orgRes = await owner.call("POST", "/v1/auth/organization/create", {
        name: slug,
        slug,
      });
      expect(orgRes.status).toBe(200);
      organizationId = orgRes.json.id;
      organizations.push(organizationId);

      const outsiderSlug = `gw-other-${Bun.randomUUIDv7()}`;
      const otherOrg = await outsider.call(
        "POST",
        "/v1/auth/organization/create",
        { name: outsiderSlug, slug: outsiderSlug },
      );
      expect(otherOrg.status).toBe(200);
      organizations.push(otherOrg.json.id);

      // Link GitHub installation and create project + secrets.
      const linkStart = await owner.call("GET", "/v1/github/install-url");
      expect(linkStart.status).toBe(200);
      const state = new URL(linkStart.json.url).searchParams.get("state")!;
      const linked = await owner.call(
        "GET",
        `/v1/github/callback?code=admin&installation_id=${INSTALLATION}&state=${state}`,
      );
      expect(linked.status).toBe(200);
      const installations = await owner.call("GET", "/v1/github/installations");
      expect(installations.status).toBe(200);

      const project = await owner.call("POST", "/v1/projects", {
        installationId: installations.json[0].id,
        name: "app",
        repository: "acme/app",
      });
      expect(project.status).toBe(201);
      projectId = project.json.id;

      expect(
        (
          await owner.call("POST", `/v1/projects/${projectId}/secrets`, {
            key: "NPM_TOKEN",
            value: "npm_secret_value_123",
          })
        ).status,
      ).toBe(201);
      expect(
        (
          await owner.call("POST", `/v1/projects/${projectId}/secrets`, {
            key: "UNREQUESTED_SECRET",
            value: "must_not_leak",
          })
        ).status,
      ).toBe(201);
    }, 30_000);

    afterAll(async () => {
      serverProc?.kill("SIGTERM");
      gatewayProc?.kill("SIGTERM");
      await Promise.all([serverProc?.exited, gatewayProc?.exited]);
      github?.stop(true);
      if (organizations.length > 0) {
        await database.client
          .delete(schema.organization)
          .where(inArray(schema.organization.id, organizations));
      }
      await database.client
        .delete(schema.runners)
        .where(eq(schema.runners.scope, "global"));
      redis?.disconnect();
      await database?.close();
    });

    test("registers a runner, rejects token reuse and spoofed labels, and lists runners", async () => {
      const tokenRes = await owner.call("POST", "/v1/runners/registration-tokens");
      expect(tokenRes.status).toBe(201);
      const regToken = tokenRes.json.token as string;
      const anon = createRunnerClient();

      // Reject spoofed reserved label before consuming token.
      expect(
        await connectCodeOf(
          anon.registerRunner({
            arch: "amd64",
            customLabels: ["isolation:dind-vm"],
            isOneShot: false,
            isolationTier: IsolationTier.DIND_SYSBOX,
            name: "bad-runner",
            os: "linux",
            provider: Provider.VPS,
            registrationToken: regToken,
          }),
        ),
      ).toBe(Code.InvalidArgument);

      // Valid registration succeeds and derives canonical labels.
      const registered = await anon.registerRunner({
        arch: "amd64",
        customLabels: ["fast-ssd"],
        isOneShot: false,
        isolationTier: IsolationTier.DIND_SYSBOX,
        name: "mock-vps-1",
        os: "linux",
        provider: Provider.VPS,
        registrationToken: regToken,
      });
      ({ runnerId, runnerToken } = registered);
      expect(runnerId).toBeTruthy();
      expect(runnerToken.startsWith("umbra_run_")).toBe(true);
      expect(registered.labels).toEqual([
        "arch:amd64",
        "fast-ssd",
        "isolation:dind-sysbox",
        "os:linux",
        "provider:vps",
      ]);

      // Token is single-use.
      expect(
        await connectCodeOf(
          anon.registerRunner({
            arch: "amd64",
            isOneShot: false,
            isolationTier: IsolationTier.DIND_SYSBOX,
            name: "duplicate",
            os: "linux",
            provider: Provider.VPS,
            registrationToken: regToken,
          }),
        ),
      ).toBe(Code.Unauthenticated);

      // Listed runners never expose tokenHash.
      const list = await owner.call("GET", "/v1/runners");
      expect(list.status).toBe(200);
      expect(list.json).toHaveLength(1);
      expect(list.json[0]).toMatchObject({
        id: runnerId,
        name: "mock-vps-1",
        status: "ONLINE",
      });
      expect(list.json[0].tokenHash).toBeUndefined();
    });

    test(
      "long-polls with Redis wake-up, streams logs via SSE with resume & archive, and uploads/downloads artifacts",
      async () => {
        const runner = createRunnerClient(runnerToken);

        // Start long-poll BEFORE triggering the pipeline.
        const pollStartedAt = Date.now();
        const claimPromise = runner.claimJob({ waitSeconds: 15 });
        await Bun.sleep(250);

        const trigger = await owner.call(
          "POST",
          `/v1/projects/${projectId}/pipelines`,
          {},
        );
        expect(trigger.status).toBe(201);

        const claimed = await claimPromise;
        const elapsedMs = Date.now() - pollStartedAt;
        expect(elapsedMs).toBeLessThan(5000);
        expect(claimed.job).toBeDefined();

        const job = claimed.job!;
        expect(job.attempt).toBe(1);
        expect(job.trust).toBe(TrustLevel.TRUSTED);
        expect(job.secrets).toEqual({ NPM_TOKEN: "npm_secret_value_123" });
        expect(job.scmToken).toBe("ghs_readonly_clone_token");
        expect(cloneTokenRequests.at(-1)).toMatchObject({
          permissions: { contents: "read" },
          repository_ids: [REPOSITORY],
        });

        // Heartbeat renews lease.
        const hb = await runner.heartbeat({
          attempt: job.attempt,
          jobId: job.jobId,
        });
        expect(hb.action).toBe(LeaseAction.CONTINUE);
        expect(hb.leaseExpiresAtUnix).toBeGreaterThan(0n);

        // Append chunks 1 & 2, then resend chunk 1 (idempotent!).
        const chunk1 = new TextEncoder().encode("step 1: compiling...\n");
        const chunk2 = new TextEncoder().encode("step 2: testing...\n");
        const chunk3 = new TextEncoder().encode("step 3: done!\n");

        const log1 = await runner.appendLog({
          attempt: job.attempt,
          data: chunk1,
          jobId: job.jobId,
          seq: 1n,
          stepName: "compile",
          timestampMs: BigInt(Date.now()),
        });
        expect(log1.action).toBe(LeaseAction.CONTINUE);
        expect(log1.acceptedBytes).toBe(BigInt(chunk1.byteLength));

        const log2 = await runner.appendLog({
          attempt: job.attempt,
          data: chunk2,
          jobId: job.jobId,
          seq: 2n,
          stepName: "compile",
          timestampMs: BigInt(Date.now()),
        });
        expect(log2.acceptedBytes).toBe(
          BigInt(chunk1.byteLength + chunk2.byteLength),
        );

        const dup1 = await runner.appendLog({
          attempt: job.attempt,
          data: chunk1,
          jobId: job.jobId,
          seq: 1n,
          stepName: "compile",
          timestampMs: BigInt(Date.now()),
        });
        expect(dup1.acceptedBytes).toBe(log2.acceptedBytes);

        // Outsider from another tenant cannot stream logs or list artifacts.
        const outsiderSse = await fetch(
          `${serverBase}/v1/jobs/${job.jobId}/logs/stream`,
          { headers: { cookie: outsider.getCookie() } },
        );
        expect(outsiderSse.status).toBe(404);

        // Late-connecting SSE client receives chunks 1 and 2 from start, then chunk 3 live!
        const liveStreamPromise = readSseEvents(
          `${serverBase}/v1/jobs/${job.jobId}/logs/stream`,
          { cookie: owner.getCookie() },
        );

        // Wait briefly for the client to receive the first 2 events, then push chunk 3.
        const firstTwo = await readSseEvents(
          `${serverBase}/v1/jobs/${job.jobId}/logs/stream`,
          { cookie: owner.getCookie() },
          { stopAfter: 2 },
        );
        expect(firstTwo.map((e) => (e.data as { seq: number }).seq)).toEqual([
          1, 2,
        ]);

        // Resume with Last-Event-ID from chunk 1: should receive chunk 2, then chunk 3, then done!
        const resumedPromise = readSseEvents(
          `${serverBase}/v1/jobs/${job.jobId}/logs/stream`,
          {
            cookie: owner.getCookie(),
            "last-event-id": firstTwo[0]!.id,
          },
        );

        await runner.appendLog({
          attempt: job.attempt,
          data: chunk3,
          jobId: job.jobId,
          seq: 3n,
          stepName: "compile",
          timestampMs: BigInt(Date.now()),
        });

        // Artifact upload via presigned PUT URL + direct upload to SeaweedFS.
        const artifactBytes = new TextEncoder().encode("compiled-binary-data");
        expect(
          await connectCodeOf(
            runner.createArtifactUpload({
              attempt: job.attempt,
              jobId: job.jobId,
              name: "../escape.txt",
              sizeBytes: 10n,
            }),
          ),
        ).toBe(Code.InvalidArgument);
        expect(
          await connectCodeOf(
            runner.createArtifactUpload({
              attempt: job.attempt,
              jobId: job.jobId,
              name: "dist/too-big.bin",
              sizeBytes: 2_000_000_000n,
            }),
          ),
        ).toBe(Code.ResourceExhausted);

        const upload = await runner.createArtifactUpload({
          attempt: job.attempt,
          contentType: "text/plain",
          jobId: job.jobId,
          name: "dist/app.txt",
          sizeBytes: BigInt(artifactBytes.byteLength),
        });
        expect(upload.objectKey).toBe(
          `${organizationId}/${projectId}/artifacts/${job.jobId}/${job.attempt}/dist/app.txt`,
        );

        const putRes = await fetch(upload.uploadUrl, {
          body: artifactBytes,
          headers: { "content-type": "text/plain" },
          method: "PUT",
        });
        expect(putRes.ok).toBe(true);

        // User lists and downloads artifact via presigned GET URL.
        const artifactsList = await owner.call(
          "GET",
          `/v1/jobs/${job.jobId}/artifacts`,
        );
        expect(artifactsList.status).toBe(200);
        expect(artifactsList.json).toHaveLength(1);
        expect(artifactsList.json[0].id).toBe(upload.artifactId);

        const dl = await owner.call(
          "GET",
          `/v1/artifacts/${upload.artifactId}/download`,
        );
        expect(dl.status).toBe(200);
        const downloaded = await (await fetch(dl.json.downloadUrl)).text();
        expect(downloaded).toBe("compiled-binary-data");

        // Outsider cannot download artifact.
        expect(
          (
            await outsider.call(
              "GET",
              `/v1/artifacts/${upload.artifactId}/download`,
            )
          ).status,
        ).toBe(404);

        // Finish job: closes live SSE streams and compacts chunks into immutable S3 archive.
        const result = await runner.reportJobResult({
          attempt: job.attempt,
          exitCode: 0,
          jobId: job.jobId,
          outcome: JobOutcome.SUCCEEDED,
        });
        expect(result.accepted).toBe(true);

        const liveEvents = await liveStreamPromise;
        expect(liveEvents.map((e) => e.event)).toEqual([
          "log",
          "log",
          "log",
          "done",
        ]);
        expect(
          liveEvents
            .filter((e) => e.event === "log")
            .map((e) => (e.data as { seq: number }).seq),
        ).toEqual([1, 2, 3]);

        const resumedEvents = await resumedPromise;
        expect(resumedEvents.map((e) => e.event)).toEqual([
          "log",
          "log",
          "done",
        ]);
        expect(
          resumedEvents
            .filter((e) => e.event === "log")
            .map((e) => (e.data as { seq: number }).seq),
        ).toEqual([2, 3]);

        // Verify archive persisted in PostgreSQL & S3 and works even after Redis stream expires.
        const [attemptRow] = await database.client
          .select()
          .from(schema.jobAttempts)
          .where(eq(schema.jobAttempts.jobId, job.jobId));
        expect(attemptRow?.logUri).toBe(
          `${organizationId}/${projectId}/logs/${job.jobId}/1/archive.jsonl`,
        );

        await redis.del(logStreamKey(job.jobId, job.attempt));
        const archivedEvents = await readSseEvents(
          `${serverBase}/v1/jobs/${job.jobId}/logs/stream`,
          { cookie: owner.getCookie() },
        );
        expect(archivedEvents.map((e) => e.event)).toEqual([
          "log",
          "log",
          "log",
          "done",
        ]);

        const archivedResumed = await readSseEvents(
          `${serverBase}/v1/jobs/${job.jobId}/logs/stream`,
          {
            cookie: owner.getCookie(),
            "last-event-id": "archive:1",
          },
        );
        expect(
          archivedResumed
            .filter((e) => e.event === "log")
            .map((e) => (e.data as { seq: number }).seq),
        ).toEqual([2, 3]);
      },
      25_000,
    );

    test("cancels a running job via heartbeat signal and rejects stale runners after lease expiry", async () => {
      const runner = createRunnerClient(runnerToken);

      // Mid-job cancellation flow.
      const run1 = await owner.call(
        "POST",
        `/v1/projects/${projectId}/pipelines`,
        {},
      );
      expect(run1.status).toBe(201);
      const claimed1 = (await runner.claimJob({ waitSeconds: 2 })).job!;
      expect(claimed1).toBeDefined();

      expect(
        (await owner.call("POST", `/v1/pipelines/${run1.json.id}/cancel`))
          .status,
      ).toBe(202);

      const cancelHb = await runner.heartbeat({
        attempt: claimed1.attempt,
        jobId: claimed1.jobId,
      });
      expect(cancelHb.action).toBe(LeaseAction.CANCEL);

      const canceled = await runner.reportJobResult({
        attempt: claimed1.attempt,
        exitCode: 130,
        jobId: claimed1.jobId,
        outcome: JobOutcome.CANCELED,
      });
      expect(canceled.accepted).toBe(true);

      // Lease expiry & stale-attempt fencing.
      const run2 = await owner.call(
        "POST",
        `/v1/projects/${projectId}/pipelines`,
        {},
      );
      expect(run2.status).toBe(201);
      const claimed2 = (await runner.claimJob({ waitSeconds: 2 })).job!;
      expect(claimed2.attempt).toBe(1);

      await database.client.execute(
        sql`UPDATE jobs SET lease_expires_at = now() - interval '5 seconds' WHERE id = ${claimed2.jobId}`,
      );
      const swept = await sweepJobs(database.client);
      expect(swept.queued).toContain(claimed2.jobId);

      // Stale attempt 1 is rejected on EVERY runner write.
      expect(
        (
          await runner.heartbeat({
            attempt: 1,
            jobId: claimed2.jobId,
          })
        ).action,
      ).toBe(LeaseAction.ABORT);

      expect(
        (
          await runner.appendLog({
            attempt: 1,
            data: new TextEncoder().encode("stale output"),
            jobId: claimed2.jobId,
            seq: 1n,
            stepName: "compile",
            timestampMs: BigInt(Date.now()),
          })
        ).action,
      ).toBe(LeaseAction.ABORT);

      expect(
        await connectCodeOf(
          runner.createArtifactUpload({
            attempt: 1,
            jobId: claimed2.jobId,
            name: "stale.bin",
            sizeBytes: 5n,
          }),
        ),
      ).toBe(Code.FailedPrecondition);

      expect(
        (
          await runner.reportJobResult({
            attempt: 1,
            exitCode: 0,
            jobId: claimed2.jobId,
            outcome: JobOutcome.SUCCEEDED,
          })
        ).accepted,
      ).toBe(false);

      // Re-claim as attempt 2 and finish cleanly.
      const retry = (await runner.claimJob({ waitSeconds: 2 })).job!;
      expect(retry.jobId).toBe(claimed2.jobId);
      expect(retry.attempt).toBe(2);
      expect(
        (
          await runner.reportJobResult({
            attempt: 2,
            exitCode: 0,
            jobId: retry.jobId,
            outcome: JobOutcome.SUCCEEDED,
          })
        ).accepted,
      ).toBe(true);
    });

    test("isolates untrusted fork PRs to one-shot global dind-vm runners without secrets, and enforces revocation", async () => {
      await database.client
        .update(schema.organizationLimits)
        .set({ allowGlobalFleet: true })
        .where(eq(schema.organizationLimits.organizationId, organizationId));

      const globalReg = await owner.call(
        "POST",
        "/v1/admin/fleet/registration-tokens",
      );
      expect(globalReg.status).toBe(201);

      const globalRunner = await createRunnerClient().registerRunner({
        arch: "amd64",
        isOneShot: true,
        isolationTier: IsolationTier.DIND_VM,
        name: "ec2-spot-1",
        os: "linux",
        provider: Provider.EC2,
        registrationToken: globalReg.json.token,
      });

      // Trigger untrusted fork PR via signed webhook.
      const payload = JSON.stringify({
        action: "opened",
        installation: { id: INSTALLATION },
        pull_request: {
          head: { repo: { id: REPOSITORY + 99 }, sha: randomSha() },
          number: 42,
        },
        repository: { full_name: "acme/app", id: REPOSITORY },
      });
      const sig = createHmac("sha256", WEBHOOK_SECRET)
        .update(payload)
        .digest("hex");
      const wh = await fetch(`${serverBase}/webhooks/github`, {
        body: payload,
        headers: {
          "content-type": "application/json",
          "x-github-delivery": Bun.randomUUIDv7(),
          "x-github-event": "pull_request",
          "x-hub-signature-256": `sha256=${sig}`,
        },
        method: "POST",
      });
      expect(wh.status).toBe(200);

      // Persistent org dind-sysbox runner must NOT claim untrusted fork PRs.
      const orgClient = createRunnerClient(runnerToken);
      expect((await orgClient.claimJob({ waitSeconds: 0 })).job).toBeUndefined();

      // One-shot global dind-vm runner claims it with NO secrets.
      const oneShotClient = createRunnerClient(globalRunner.runnerToken);
      const untrustedJob = (await oneShotClient.claimJob({ waitSeconds: 2 }))
        .job!;
      expect(untrustedJob).toBeDefined();
      expect(untrustedJob.trust).toBe(TrustLevel.UNTRUSTED);
      expect(untrustedJob.secrets).toEqual({});

      // One-shot runner cannot claim a second job.
      expect(
        await connectCodeOf(oneShotClient.claimJob({ waitSeconds: 0 })),
      ).toBe(Code.PermissionDenied);

      expect(
        (
          await oneShotClient.reportJobResult({
            attempt: untrustedJob.attempt,
            exitCode: 0,
            jobId: untrustedJob.jobId,
            outcome: JobOutcome.SUCCEEDED,
          })
        ).accepted,
      ).toBe(true);

      // Platform admin lists and revokes global runner.
      const fleet = await owner.call("GET", "/v1/admin/fleet/runners");
      expect(fleet.status).toBe(200);
      expect(
        fleet.json.some((r: { id: string }) => r.id === globalRunner.runnerId),
      ).toBe(true);
      expect(
        (
          await owner.call(
            "POST",
            `/v1/admin/fleet/runners/${globalRunner.runnerId}/revoke`,
          )
        ).status,
      ).toBe(200);

      // Org owner revokes org runner; bearer token immediately fails authentication.
      const revoked = await owner.call("POST", `/v1/runners/${runnerId}/revoke`);
      expect(revoked.status).toBe(200);
      expect(revoked.json.revokedAt).toBeTruthy();
      expect(revoked.json.status).toBe("OFFLINE");

      expect(
        await connectCodeOf(orgClient.heartbeat({ attempt: 0, jobId: "" })),
      ).toBe(Code.Unauthenticated);
      expect(
        await connectCodeOf(orgClient.claimJob({ waitSeconds: 0 })),
      ).toBe(Code.Unauthenticated);
    });
  },
);

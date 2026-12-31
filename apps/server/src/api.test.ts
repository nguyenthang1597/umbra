// oxlint-disable max-lines-per-function max-lines
// Drives the real server and worker against a stand-in for GitHub.
import { decryptSecret, parseKeyring } from "@libs/ci";
import { createDb, schema } from "@libs/database";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";

import type { app as ServerApp } from "./app";

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;

const random = () => Math.floor(Math.random() * 1_000_000_000);
const randomSha = () =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString("hex");

const INSTALLATION = random();
const REPOSITORY = random();
const WEBHOOK_SECRET = "webhook-secret-for-tests";
const ENCRYPTION_KEYS = `1:${Buffer.alloc(32, 7).toString("base64")}`;
const PIPELINE = JSON.stringify({
  jobs: {
    build: { steps: [{ image: "alpine", name: "s", run: "true" }] },
  },
  version: 1,
});

const push = () => ({
  deleted: false,
  head_commit: { id: randomSha() },
  installation: { id: INSTALLATION },
  ref: "refs/heads/main",
  repository: { full_name: "acme/app", id: REPOSITORY },
});

const pullRequest = (headRepository: number) => ({
  action: "opened",
  installation: { id: INSTALLATION },
  pull_request: {
    head: { repo: { id: headRepository }, sha: randomSha() },
    number: 7,
  },
  repository: { full_name: "acme/app", id: REPOSITORY },
});

const until = async (condition: () => unknown) => {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await condition()) {
      return;
    }
    await Bun.sleep(100);
  }
  throw new Error("Timed out");
};

const getPipelineTrust = async (
  dbClient: ReturnType<typeof createDb>["client"],
  id: string,
) => {
  const [row] = await dbClient
    .select()
    .from(schema.pipelines)
    .where(eq(schema.pipelines.id, id));
  return row!.trust;
};

describe.skipIf(!databaseUrl || !redisUrl)("control plane API", () => {
  const keys = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  const checkRuns: Record<string, unknown>[] = [];
  const tokenRequests: unknown[] = [];
  let github: ReturnType<typeof Bun.serve>;
  let database: ReturnType<typeof createDb>;
  let app: typeof ServerApp;
  let base: string;
  let environment: Record<string, string>;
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
      tokenRequests.push(await request.json());
      return Response.json({ token: "installation-token" });
    }
    if (route === "GET /repos/acme/app/installation") {
      return Response.json({ id: INSTALLATION });
    }
    if (route === "GET /repos/acme/garbled/installation") {
      return new Response("not json");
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
    if (route === "GET /repos/acme/app/commits/heads/broken") {
      return new Response("boom", { status: 500 });
    }
    if (route === "GET /repos/acme/app/contents/.umbra/pipeline.yml") {
      return new Response(PIPELINE);
    }
    if (pathname.startsWith("/repos/acme/app/check-runs")) {
      checkRuns.push((await request.json()) as Record<string, unknown>);
      return Response.json({ id: checkRuns.length });
    }
    return new Response("not found", { status: 404 });
  };

  /** A browser-like client; each has its own address for rate limiting. */
  const client = () => {
    let cookie = "";
    const address = `10.${random() % 255}.${random() % 255}.${random() % 255}`;
    return async (
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const payload =
        body === undefined || typeof body === "string"
          ? body
          : JSON.stringify(body);
      const response = await fetch(`${base}${path}`, {
        body: payload,
        headers: {
          ...(payload ? { "content-type": "application/json" } : {}),
          cookie,
          origin: base,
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
  };
  type Client = ReturnType<typeof client>;

  const signIn = async (platformRole?: string) => {
    const call = client();
    const email = `u-${Bun.randomUUIDv7()}@example.com`;
    const password = "password-123456";
    const signUp = await call("POST", "/v1/auth/sign-up/email", {
      email,
      name: "Test",
      password,
    });
    expect(signUp.status).toBe(200);
    await database.client
      .update(schema.user)
      .set({ emailVerified: true, role: platformRole })
      .where(eq(schema.user.email, email));
    const session = await call("POST", "/v1/auth/sign-in/email", {
      email,
      password,
    });
    expect(session.status).toBe(200);
    return { call, userId: session.json.user.id as string };
  };

  const createOrganization = async (call: Client) => {
    const slug = `org-${Bun.randomUUIDv7()}`;
    const response = await call("POST", "/v1/auth/organization/create", {
      name: slug,
      slug,
    });
    expect(response.status).toBe(200);
    organizations.push(response.json.id);
    return response.json.id as string;
  };

  const webhook = (
    event: string,
    payload: unknown,
    { delivery = Bun.randomUUIDv7(), secret = WEBHOOK_SECRET } = {},
  ) => {
    const body = JSON.stringify(payload, null, 2);
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    return client()("POST", "/webhooks/github", body, {
      "x-github-delivery": delivery,
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${signature}`,
    });
  };

  let owner: Awaited<ReturnType<typeof signIn>>;
  let member: Awaited<ReturnType<typeof signIn>>;
  let outsider: Awaited<ReturnType<typeof signIn>>;
  let organizationId: string;
  let projectId: string;

  beforeAll(async () => {
    database = createDb(databaseUrl!, {});
    await migrate(database.client, {
      migrationsFolder: `${import.meta.dir}/../../../libs/database/migrations`,
    });
    github = Bun.serve({ fetch: fakeGitHub, port: 0 });
    const githubUrl = `http://127.0.0.1:${github.port}`;
    const port = 40_000 + (random() % 20_000);
    base = `http://localhost:${port}`;
    environment = {
      BETTER_AUTH_URL: base,
      DATABASE_URL: databaseUrl!,
      ENCRYPTION_KEYS,
      GITHUB_API_URL: githubUrl,
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: keys.privateKey,
      GITHUB_APP_SLUG: "umbra-test",
      GITHUB_CLIENT_ID: "client",
      GITHUB_CLIENT_SECRET: "client-secret",
      GITHUB_URL: githubUrl,
      GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
      REDIS_URL: redisUrl!,
      SECRETS: "1:test-secret-0123456789abcdefghijklmnop",
    };
    // The app reads its configuration when first imported.
    Object.assign(process.env, environment);
    ({ app } = await import("./app"));
    app.listen(port);

    owner = await signIn();
    member = await signIn();
    outsider = await signIn();
    organizationId = await createOrganization(owner.call);
    await createOrganization(outsider.call);
    await database.client.insert(schema.member).values({
      createdAt: new Date(),
      id: Bun.randomUUIDv7(),
      organizationId,
      role: "member",
      userId: member.userId,
    });
    await member.call("POST", "/v1/auth/organization/set-active", {
      organizationId,
    });
  });

  afterAll(async () => {
    await app?.stop();
    github?.stop(true);
    if (organizations.length > 0) {
      await database.client
        .delete(schema.organization)
        .where(inArray(schema.organization.id, organizations));
    }
    await database?.close();
  });

  test("requires a session and our own origin", async () => {
    expect((await client()("GET", "/v1/projects")).status).toBe(401);
    const foreign = await owner.call(
      "POST",
      "/v1/runners/registration-tokens",
      undefined,
      { origin: "https://evil.example" },
    );
    expect(foreign.status).toBe(403);
  });

  test("links an installation only for its GitHub admin", async () => {
    const { json } = await owner.call("GET", "/v1/github/install-url");
    const state = new URL(json.url).searchParams.get("state")!;
    const callback = (call: Client, code: string, value = state) =>
      call(
        "GET",
        `/v1/github/callback?code=${code}&installation_id=${INSTALLATION}&state=${value}`,
      );

    expect((await member.call("GET", "/v1/github/install-url")).status).toBe(
      403,
    );
    expect((await callback(owner.call, "reader")).status).toBe(403);
    expect((await callback(outsider.call, "admin")).status).toBe(400);
    expect((await callback(owner.call, "admin", `${state}x`)).status).toBe(400);
    expect((await callback(owner.call, "admin")).status).toBe(200);
    expect((await callback(owner.call, "admin")).status).toBe(409);
  });

  test("manages projects within one organization", async () => {
    const listed = await owner.call("GET", "/v1/github/installations");
    const body = {
      installationId: listed.json[0].id,
      name: "app",
      repository: "acme/app",
    };
    const create = (call: Client, changes = {}) =>
      call("POST", "/v1/projects", { ...body, ...changes });

    expect((await create(member.call)).status).toBe(403);
    expect((await create(outsider.call)).status).toBe(404);
    expect(
      (await create(owner.call, { repository: "acme/other" })).status,
    ).toBe(400);
    expect((await create(owner.call, { repository: "../x" })).status).toBe(400);

    const failed = await create(owner.call, { repository: "acme/garbled" });
    expect(failed.status).toBe(500);
    expect(failed.json).toEqual({
      detail: "Internal Server Error",
      status: 500,
    });

    const created = await create(owner.call);
    expect(created.status).toBe(201);
    projectId = created.json.id;
    expect(tokenRequests.at(-1)).toEqual({
      permissions: { metadata: "read" },
      repositories: ["app"],
    });
    expect((await create(owner.call)).status).toBe(409);
    expect((await member.call("GET", "/v1/projects")).json).toHaveLength(1);
    expect((await outsider.call("GET", "/v1/projects")).json).toHaveLength(0);

    const path = `/v1/projects/${projectId}`;
    expect((await outsider.call("GET", path)).status).toBe(404);
    expect(
      (await outsider.call("PATCH", path, { name: "stolen" })).status,
    ).toBe(404);
    expect((await outsider.call("DELETE", path)).status).toBe(404);
    expect((await owner.call("PATCH", path, {})).status).toBe(422);
    expect((await owner.call("PATCH", path, { name: "web" })).json.name).toBe(
      "web",
    );
  });

  test("stores secrets encrypted and never returns them", async () => {
    const path = `/v1/projects/${projectId}/secrets`;
    const create = (call: Client) =>
      call("POST", path, { key: "TOKEN", value: "first-value" });

    expect((await create(member.call)).status).toBe(403);
    expect((await create(outsider.call)).status).toBe(404);
    expect((await create(owner.call)).status).toBe(201);
    expect((await create(owner.call)).status).toBe(409);
    expect(
      (await owner.call("PUT", `${path}/TOKEN`, { value: "second-value" }))
        .status,
    ).toBe(200);
    expect(
      (await owner.call("PUT", `${path}/MISSING`, { value: "v" })).status,
    ).toBe(404);

    const listed = await member.call("GET", path);
    expect(listed.json).toMatchObject([{ key: "TOKEN" }]);
    expect(listed.text).not.toContain("value");

    const [row] = await database.client
      .select()
      .from(schema.secrets)
      .where(eq(schema.secrets.projectId, projectId));
    const scope = { key: "TOKEN", organizationId, projectId };
    expect(decryptSecret(row!, scope, parseKeyring(ENCRYPTION_KEYS))).toBe(
      "second-value",
    );

    expect((await member.call("DELETE", `${path}/TOKEN`)).status).toBe(403);
    expect((await owner.call("DELETE", `${path}/TOKEN`)).status).toBe(204);
  });

  test("triggers and cancels pipelines", async () => {
    const path = `/v1/projects/${projectId}/pipelines`;
    const trigger = (ref?: string) => member.call("POST", path, { ref });

    expect((await trigger("refs/pull/1/head")).status).toBe(422);
    expect((await trigger("refs/heads/missing")).status).toBe(400);
    const upstream = await trigger("refs/heads/broken");
    expect(upstream.status).toBe(502);
    expect((await outsider.call("POST", path, {})).status).toBe(404);

    const created = await trigger();
    expect(created.status).toBe(201);
    expect(tokenRequests.at(-1)).toEqual({
      permissions: { contents: "read" },
      repository_ids: [REPOSITORY],
    });

    const pipeline = `/v1/pipelines/${created.json.id}`;
    expect((await member.call("GET", pipeline)).json).toMatchObject({
      commitSha: "a".repeat(40),
      jobs: [{ name: "build", status: "QUEUED" }],
      trust: "trusted",
    });
    expect((await outsider.call("GET", pipeline)).status).toBe(404);
    expect((await outsider.call("POST", `${pipeline}/cancel`)).status).toBe(
      404,
    );
    expect((await member.call("POST", `${pipeline}/cancel`)).status).toBe(202);
    expect((await member.call("GET", pipeline)).json.status).toBe("CANCELED");
  });

  test("issues registration tokens by scope", async () => {
    const path = "/v1/runners/registration-tokens";
    const fleet = "/v1/admin/fleet/registration-tokens";
    expect((await member.call("POST", path)).status).toBe(403);
    expect((await owner.call("POST", fleet)).status).toBe(403);

    const scoped = await owner.call("POST", path);
    const admin = await signIn("admin");
    const global = await admin.call("POST", fleet);

    expect(scoped.status).toBe(201);
    expect(global.status).toBe(201);
    const rows = await database.client
      .select()
      .from(schema.runnerRegistrationTokens)
      .where(
        eq(
          schema.runnerRegistrationTokens.tokenHash,
          new Bun.CryptoHasher("sha256")
            .update(scoped.json.token)
            .digest("hex"),
        ),
      );
    expect(rows).toMatchObject([{ organizationId, scope: "organization" }]);
  });

  test("runs signed webhooks once, trusting only the repository", async () => {
    const first = push();
    const delivery = Bun.randomUUIDv7();

    expect((await webhook("push", first, { secret: "wrong" })).status).toBe(
      401,
    );
    const created = await webhook("push", first, { delivery });
    expect(created.json.status).toBe("created");
    expect((await webhook("push", first, { delivery })).json.status).toBe(
      "duplicate",
    );
    // A captured body replayed under a new delivery id.
    expect((await webhook("push", first)).json.status).toBe("duplicate");

    const fork = await webhook("pull_request", pullRequest(REPOSITORY + 1));
    const own = await webhook("pull_request", pullRequest(REPOSITORY));
    expect(own.json.status).toBe("ignored");
    expect((await webhook("ping", { zen: "hi" })).json.status).toBe("ignored");

    expect(
      await getPipelineTrust(database.client, created.json.pipelineIds[0]),
    ).toBe("trusted");
    expect(
      await getPipelineTrust(database.client, fork.json.pipelineIds[0]),
    ).toBe("untrusted");
  });

  test("the worker reports statuses and recovers lost leases", async () => {
    const { json } = await webhook("push", push());
    const pipelineId = json.pipelineIds[0] as string;
    const reports = () =>
      checkRuns.filter((run) => run.external_id === pipelineId);

    // Stands in for a runner that claimed the job and then vanished.
    await database.client.execute(
      sql`UPDATE jobs SET status = 'RUNNING', attempt = 1, lease_expires_at = now() - interval '1 minute' WHERE pipeline_id = ${pipelineId}`,
    );
    const worker = Bun.spawn(["bun", "src/index.ts"], {
      cwd: `${import.meta.dir}/../../worker`,
      env: { ...process.env, ...environment },
      stderr: "inherit",
      stdout: "ignore",
    });
    try {
      await until(async () => {
        const [job] = await database.client
          .select()
          .from(schema.jobs)
          .where(eq(schema.jobs.pipelineId, pipelineId));
        return job!.status === "QUEUED";
      });
      await until(() => reports().length > 0);
      await owner.call("POST", `/v1/pipelines/${pipelineId}/cancel`);
      await until(() => reports().at(-1)?.conclusion === "cancelled");
    } finally {
      worker.kill("SIGTERM");
    }
    expect(await worker.exited).toBe(0);
    expect(reports()[0]).toMatchObject({ name: "umbra" });
  }, 60_000);

  test("serves the OpenAPI document", async () => {
    const response = await client()("GET", "/v1/openapi/json");

    expect(response.status).toBe(200);
    expect(Object.keys(response.json.paths)).toContain("/v1/projects/");
  });

  test("manages organization limits as platform admin", async () => {
    expect(
      (
        await owner.call(
          "GET",
          `/v1/admin/organizations/${organizationId}/limits`,
        )
      ).status,
    ).toBe(403);

    const admin = await signIn("admin");
    const initial = await admin.call(
      "GET",
      `/v1/admin/organizations/${organizationId}/limits`,
    );
    expect(initial.status).toBe(200);
    expect(initial.json.allowGlobalFleet).toBe(false);

    const updated = await admin.call(
      "PATCH",
      `/v1/admin/organizations/${organizationId}/limits`,
      { allowGlobalFleet: true, maxConcurrentJobs: 25 },
    );
    expect(updated.status).toBe(200);
    expect(updated.json).toMatchObject({
      allowGlobalFleet: true,
      maxConcurrentJobs: 25,
    });

    expect(
      (await admin.call("GET", "/v1/admin/organizations/missing-org/limits"))
        .status,
    ).toBe(404);
  });

  test("handles GitHub installation suspend, unsuspend, and uninstall webhooks", async () => {
    const suspend = await webhook("installation", {
      action: "suspend",
      installation: { id: INSTALLATION },
    });
    expect(suspend.status).toBe(200);
    expect(suspend.json.status).toBe("suspended");

    // Suspended installation blocks manual triggers and push webhooks.
    expect(
      (
        await owner.call("POST", `/v1/projects/${projectId}/pipelines`, {})
      ).status,
    ).toBe(400);
    expect((await webhook("push", push())).json.status).toBe("ignored");

    const unsuspend = await webhook("installation", {
      action: "unsuspend",
      installation: { id: INSTALLATION },
    });
    expect(unsuspend.status).toBe(200);
    expect(unsuspend.json.status).toBe("unsuspended");
    expect(
      (
        await owner.call("POST", `/v1/projects/${projectId}/pipelines`, {})
      ).status,
    ).toBe(201);

    const deleted = await webhook("installation", {
      action: "deleted",
      installation: { id: INSTALLATION },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.json.status).toBe("uninstalled");

    // Uninstalled detaches projects while preserving them.
    const [project] = await database.client
      .select({ scmInstallationId: schema.projects.scmInstallationId })
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId));
    expect(project?.scmInstallationId).toBeNull();
    expect((await owner.call("GET", "/v1/github/installations")).json).toEqual(
      [],
    );
  });
});

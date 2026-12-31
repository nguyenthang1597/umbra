// oxlint-disable max-lines-per-function
import { createDb, schema } from "@libs/database";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";

import type { CheckRun, Scm } from "./scm";
import type { Database, Lease } from "./transitions";

import { claimJob } from "./claim";
import { finishJob, renewLease } from "./leases";
import {
  cancelPipeline,
  createPipeline,
  rerunJob,
  rerunPipeline,
} from "./pipelines";
import { reportStatuses } from "./reports";
import { sweepJobs } from "./sweeper";

const url = process.env.TEST_DATABASE_URL;

type JobsInFile = Record<string, { needs?: string[]; runs_on?: string[] }>;

const file = (jobs: JobsInFile) =>
  JSON.stringify({
    jobs: Object.fromEntries(
      Object.entries(jobs).map(([name, job]) => [
        name,
        { ...job, steps: [{ image: "alpine", name: "s", run: "true" }] },
      ]),
    ),
    version: 1,
  });

const single = file({ only: {} });
const diamond = file({
  build: {},
  deploy: { needs: ["test-a", "test-b"] },
  "test-a": { needs: ["build"] },
  "test-b": { needs: ["build"] },
});

describe.skipIf(!url)("pipeline execution", () => {
  let database: ReturnType<typeof createDb>;
  let db: Database;
  const organizations: string[] = [];
  const runners: string[] = [];

  beforeAll(async () => {
    database = createDb(url!, {}, { max: 20 });
    db = database.client;
    await migrate(db, {
      migrationsFolder: `${import.meta.dir}/../../database/migrations`,
    });
  });

  afterAll(async () => {
    if (organizations.length > 0) {
      await db
        .delete(schema.organization)
        .where(inArray(schema.organization.id, organizations));
    }
    if (runners.length > 0) {
      await db
        .delete(schema.runners)
        .where(inArray(schema.runners.id, runners));
    }
    await database.close();
  });

  const tenant = async () => {
    const id = Bun.randomUUIDv7();
    organizations.push(id);
    await db
      .insert(schema.organization)
      .values({ createdAt: new Date(), id, name: id, slug: id });
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "p", organizationId: id, repoUrl: "https://x.test/r" })
      .returning();
    return { organizationId: id, projectId: project!.id };
  };
  type Tenant = Awaited<ReturnType<typeof tenant>>;

  const trigger = (
    owner: Tenant,
    source: string,
    trust: "trusted" | "untrusted" = "trusted",
  ) =>
    createPipeline(db, {
      ...owner,
      commitSha: "0".repeat(40),
      ref: "refs/heads/main",
      source,
      triggerType: "manual",
      trust,
    });

  const runner = async (
    organizationId: string | null,
    extra: Partial<typeof schema.runners.$inferInsert> = {},
  ) => {
    const [row] = await db
      .insert(schema.runners)
      .values({
        isolationTier: "dind-sysbox",
        name: "r",
        organizationId,
        provider: "vps",
        scope: organizationId ? "organization" : "global",
        tokenHash: Bun.randomUUIDv7(),
        ...extra,
      })
      .returning();
    runners.push(row!.id);
    return row!.id;
  };

  const claim = async (runnerId: string) => {
    const claimed = await claimJob(db, runnerId);
    expect(claimed).toBeDefined();
    const { job } = claimed!;
    const lease: Lease = { attempt: job.attempt, jobId: job.id, runnerId };
    return { ...claimed!, lease };
  };

  const succeed = (lease: Lease) =>
    finishJob(db, lease, { exitCode: 0, outcome: "SUCCEEDED" });

  const statuses = async (pipelineId: string) => {
    const rows = await db
      .select({ name: schema.jobs.name, status: schema.jobs.status })
      .from(schema.jobs)
      .where(eq(schema.jobs.pipelineId, pipelineId));
    return Object.fromEntries(rows.map((row) => [row.name, row.status]));
  };

  const pipelineOf = async (pipelineId: string) => {
    const [row] = await db
      .select()
      .from(schema.pipelines)
      .where(eq(schema.pipelines.id, pipelineId));
    return row!;
  };

  const expire = (
    jobId: string,
    column: "lease_expires_at" | "started_at" | "queued_at",
  ) =>
    db.execute(
      sql`UPDATE jobs SET ${sql.identifier(column)} = now() - interval '2 days' WHERE id = ${jobId}`,
    );

  test("runs a diamond in dependency order", async () => {
    const owner = await tenant();
    const runnerId = await runner(owner.organizationId);
    const { pipelineId, queued } = await trigger(owner, diamond);

    expect(queued).toHaveLength(1);
    expect(await statuses(pipelineId)).toEqual({
      build: "QUEUED",
      deploy: "PENDING",
      "test-a": "PENDING",
      "test-b": "PENDING",
    });

    const build = await claim(runnerId);
    expect(build.job.name).toBe("build");
    expect((await pipelineOf(pipelineId)).status).toBe("RUNNING");
    expect((await succeed(build.lease)).queued).toHaveLength(2);

    const first = await claim(runnerId);
    const second = await claim(runnerId);
    expect((await succeed(first.lease)).queued).toHaveLength(0);
    expect((await statuses(pipelineId)).deploy).toBe("PENDING");
    expect((await succeed(second.lease)).queued).toHaveLength(1);

    const deploy = await claim(runnerId);
    await succeed(deploy.lease);
    const finished = await pipelineOf(pipelineId);
    expect(finished.status).toBe("SUCCEEDED");
    expect(finished.finishedAt).not.toBeNull();
  });

  test("unlocks a child when its parents finish at the same moment", async () => {
    const owner = await tenant();
    const runnerId = await runner(owner.organizationId);
    const join = file({ a: {}, b: {}, child: { needs: ["a", "b"] } });

    for (let round = 0; round < 10; round += 1) {
      const { pipelineId } = await trigger(owner, join);
      const a = await claim(runnerId);
      const b = await claim(runnerId);
      await Promise.all([succeed(a.lease), succeed(b.lease)]);

      expect((await statuses(pipelineId)).child).toBe("QUEUED");
      await succeed((await claim(runnerId)).lease);
    }
  });

  test("skips descendants of a failure and fails the pipeline", async () => {
    const owner = await tenant();
    const runnerId = await runner(owner.organizationId);
    const { pipelineId } = await trigger(owner, diamond);

    const build = await claim(runnerId);
    await finishJob(db, build.lease, { exitCode: 1, outcome: "FAILED" });

    expect(await statuses(pipelineId)).toEqual({
      build: "FAILED",
      deploy: "SKIPPED",
      "test-a": "SKIPPED",
      "test-b": "SKIPPED",
    });
    expect((await pipelineOf(pipelineId)).status).toBe("FAILED");
  });

  test("records an invalid file as a failed pipeline", async () => {
    const owner = await tenant();
    const { error, pipelineId } = await trigger(owner, "version: 2");

    expect(error).toBeString();
    expect(await pipelineOf(pipelineId)).toMatchObject({
      error,
      status: "FAILED",
    });
  });

  test("never gives one job to two runners", async () => {
    const owner = await tenant();
    const ids = await Promise.all(
      Array.from({ length: 8 }, () => runner(owner.organizationId)),
    );
    await trigger(owner, file({ a: {}, b: {}, c: {} }));

    const claims = await Promise.all(ids.map((id) => claimJob(db, id)));
    const claimed = claims.flatMap((item) => (item ? [item.job.id] : []));

    expect(claimed).toHaveLength(3);
    expect(new Set(claimed).size).toBe(3);
  });

  test("holds the concurrency limit under simultaneous claims", async () => {
    const owner = await tenant();
    const ids = await Promise.all(
      Array.from({ length: 6 }, () => runner(owner.organizationId)),
    );
    await trigger(owner, file({ a: {}, b: {}, c: {}, d: {}, e: {}, f: {} }));
    await db
      .update(schema.organizationLimits)
      .set({ maxConcurrentJobs: 2 })
      .where(
        eq(schema.organizationLimits.organizationId, owner.organizationId),
      );

    const claims = await Promise.all(ids.map((id) => claimJob(db, id)));

    expect(claims.filter(Boolean)).toHaveLength(2);
  });

  test("matches labels", async () => {
    const owner = await tenant();
    await trigger(owner, file({ a: { runs_on: ["os:linux", "gpu"] } }));
    const lacking = await runner(owner.organizationId, {
      labels: ["os:linux"],
    });
    const having = await runner(owner.organizationId, {
      labels: ["arch:amd64", "gpu", "os:linux"],
    });

    expect(await claimJob(db, lacking)).toBeUndefined();
    expect((await claim(having)).job.name).toBe("a");
  });

  test("never claims across tenants", async () => {
    const owner = await tenant();
    const other = await tenant();
    await trigger(owner, single);

    expect(
      await claimJob(db, await runner(other.organizationId)),
    ).toBeUndefined();
  });

  test("gives untrusted jobs only to one-shot VMs", async () => {
    const owner = await tenant();
    await trigger(owner, single, "untrusted");
    const persistent = await runner(owner.organizationId);
    const oneShot = await runner(owner.organizationId, {
      isOneShot: true,
      isolationTier: "dind-vm",
      provider: "ec2",
    });

    expect(await claimJob(db, persistent)).toBeUndefined();
    expect((await claim(oneShot)).pipeline.trust).toBe("untrusted");
  });

  test("lets a one-shot runner claim exactly once", async () => {
    const owner = await tenant();
    const runnerId = await runner(owner.organizationId, { isOneShot: true });
    await trigger(owner, file({ a: {}, b: {} }));

    const claims = await Promise.all([
      claimJob(db, runnerId),
      claimJob(db, runnerId),
    ]);

    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  test("uses the global fleet only for organizations that opted in", async () => {
    const owner = await tenant();
    const label = `pool-${Bun.randomUUIDv7()}`;
    await trigger(owner, file({ a: { runs_on: [label] } }));
    const global = await runner(null, { labels: [label] });

    expect(await claimJob(db, global)).toBeUndefined();
    await db
      .update(schema.organizationLimits)
      .set({ allowGlobalFleet: true })
      .where(
        eq(schema.organizationLimits.organizationId, owner.organizationId),
      );
    expect((await claim(global)).job.organizationId).toBe(owner.organizationId);
  });

  test("retries a lost lease and rejects the stale attempt", async () => {
    const owner = await tenant();
    const runnerId = await runner(owner.organizationId);
    const { pipelineId } = await trigger(owner, single);
    const stale = (await claim(runnerId)).lease;
    expect(await renewLease(db, stale)).toBe("continue");

    await expire(stale.jobId, "lease_expires_at");
    expect((await sweepJobs(db)).queued).toContain(stale.jobId);
    expect(await renewLease(db, stale)).toBe("abort");

    // Even the same runner may not write with the old attempt number.
    const fresh = (await claim(runnerId)).lease;
    expect(fresh.attempt).toBe(2);
    expect(await renewLease(db, stale)).toBe("abort");
    expect((await succeed(stale)).accepted).toBe(false);
    expect((await statuses(pipelineId)).only).toBe("RUNNING");
    expect((await succeed(fresh)).accepted).toBe(true);

    const attempts = await db
      .select()
      .from(schema.jobAttempts)
      .where(eq(schema.jobAttempts.jobId, fresh.jobId))
      .orderBy(schema.jobAttempts.attempt);
    expect(attempts.map((item) => item.failureReason)).toEqual([
      "lease_expired",
      null,
    ]);
  });

  test("fails a job once its attempts are used up", async () => {
    const owner = await tenant();
    const runnerId = await runner(owner.organizationId);
    const { pipelineId } = await trigger(owner, single);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const { lease } = await claim(runnerId);
      await finishJob(db, lease, { outcome: "INFRASTRUCTURE_FAILURE" });
    }

    expect((await statuses(pipelineId)).only).toBe("FAILED");
    expect((await pipelineOf(pipelineId)).status).toBe("FAILED");
  });

  test.each(["started_at", "queued_at"] as const)(
    "times a job out by %s",
    async (column) => {
      const owner = await tenant();
      const { pipelineId, queued } = await trigger(owner, single);
      if (column === "started_at") {
        await claim(await runner(owner.organizationId));
      }

      await expire(queued[0]!, column);
      await sweepJobs(db);

      expect((await statuses(pipelineId)).only).toBe("TIMED_OUT");
      expect((await pipelineOf(pipelineId)).status).toBe("FAILED");
    },
  );

  test("cancels waiting jobs at once and signals running ones", async () => {
    const owner = await tenant();
    const runnerId = await runner(owner.organizationId);
    const source = file({ a: {}, b: {}, c: { needs: ["a"] } });
    const { pipelineId } = await trigger(owner, source);
    const { job, lease } = await claim(runnerId);

    expect(
      await cancelPipeline(db, { organizationId: "someone-else", pipelineId }),
    ).toBe(false);
    expect(await cancelPipeline(db, { ...owner, pipelineId })).toBe(true);

    const other = job.name === "a" ? "b" : "a";
    expect(await statuses(pipelineId)).toMatchObject({
      [job.name]: "RUNNING",
      [other]: "CANCELED",
      c: "CANCELED",
    });
    expect(await renewLease(db, lease)).toBe("cancel");

    await finishJob(db, lease, { outcome: "CANCELED" });
    expect((await pipelineOf(pipelineId)).status).toBe("CANCELED");
  });

  test("never requeues a canceled job", async () => {
    const owner = await tenant();
    const runnerId = await runner(owner.organizationId);
    const { pipelineId } = await trigger(owner, single);
    const { lease } = await claim(runnerId);
    await cancelPipeline(db, { ...owner, pipelineId });

    await expire(lease.jobId, "lease_expires_at");
    await sweepJobs(db);

    expect((await statuses(pipelineId)).only).toBe("CANCELED");
  });

  test("reports each new status once and backs off on failure", async () => {
    const owner = await tenant();
    const [installation] = await db
      .insert(schema.scmInstallations)
      .values({
        accountLogin: "acme",
        installationId: Math.floor(Math.random() * 1_000_000_000),
        organizationId: owner.organizationId,
      })
      .returning();
    await db
      .update(schema.projects)
      .set({ repositoryId: 1, scmInstallationId: installation!.id })
      .where(eq(schema.projects.id, owner.projectId));
    const { pipelineId, queued } = await trigger(owner, single);

    const sent: string[] = [];
    let failing = true;
    const record = (kind: string, run: CheckRun) => {
      if (run.externalId !== pipelineId) {
        return;
      }
      if (failing) {
        throw new Error("unavailable");
      }
      sent.push(`${kind} ${run.status}`);
    };
    const scm: Scm = {
      createCheckRun: (_repository, run) => {
        try {
          record("create", run);
          return Promise.resolve(42);
        } catch (error) {
          return Promise.reject(error);
        }
      },
      readPipelineFile: () => Promise.resolve(null),
      resolveRef: () => Promise.resolve(null),
      updateCheckRun: (_repository, _id, run) => {
        try {
          record("update", run);
          return Promise.resolve();
        } catch (error) {
          return Promise.reject(error);
        }
      },
    };

    expect((await reportStatuses(db, scm)).errors).toHaveLength(1);
    failing = false;
    // Backing off: not retried yet.
    await reportStatuses(db, scm);
    expect(sent).toEqual([]);

    await db
      .update(schema.pipelines)
      .set({ reportAfter: sql`now() - interval '1 second'` })
      .where(eq(schema.pipelines.id, pipelineId));
    await reportStatuses(db, scm);
    await reportStatuses(db, scm);
    await cancelPipeline(db, { ...owner, pipelineId });
    await Promise.all([reportStatuses(db, scm), reportStatuses(db, scm)]);

    expect(queued).toHaveLength(1);
    expect(sent).toEqual(["create PENDING", "update CANCELED"]);
  });

  test("leaves nothing runnable when cancel races a claim", async () => {
    const owner = await tenant();
    const ids = await Promise.all(
      Array.from({ length: 4 }, () => runner(owner.organizationId)),
    );

    const claimAll = () => ids.map((id) => claimJob(db, id));

    for (let round = 0; round < 10; round += 1) {
      const { pipelineId } = await trigger(owner, file({ a: {}, b: {} }));
      const [, ...claims] = await Promise.all([
        cancelPipeline(db, { ...owner, pipelineId }),
        ...claimAll(),
      ]);

      for (const item of claims) {
        if (item) {
          const lease = {
            attempt: item.job.attempt,
            jobId: item.job.id,
            runnerId: item.job.runnerId!,
          };
          expect(await renewLease(db, lease)).toBe("cancel");
          await finishJob(db, lease, { outcome: "CANCELED" });
        }
      }
      expect(await statuses(pipelineId)).toEqual({
        a: "CANCELED",
        b: "CANCELED",
      });
    }
  });

  test("reruns a failed job, resets skipped children, and claims a fresh attempt", async () => {
    const owner = await tenant();
    const runnerId = await runner(owner.organizationId);
    const { pipelineId } = await trigger(
      owner,
      file({
        a: {},
        b: { needs: ["a"] },
        c: { needs: ["b"] },
      }),
    );

    const firstClaim = (await claimJob(db, runnerId))!;
    expect(firstClaim.job.name).toBe("a");
    expect(firstClaim.job.attempt).toBe(1);

    // Active job cannot be rerun yet.
    expect(
      await rerunJob(db, {
        jobId: firstClaim.job.id,
        organizationId: owner.organizationId,
      }),
    ).toEqual({ ok: false, reason: "job_active" });

    await finishJob(
      db,
      { attempt: 1, jobId: firstClaim.job.id, runnerId },
      { exitCode: 1, outcome: "FAILED" },
    );
    expect(await statuses(pipelineId)).toEqual({
      a: "FAILED",
      b: "SKIPPED",
      c: "SKIPPED",
    });

    // Cannot rerun downstream skipped job while its parent is still FAILED.
    const [jobB] = await db
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.pipelineId, pipelineId),
          eq(schema.jobs.name, "b"),
        ),
      );
    expect(
      await rerunJob(db, {
        jobId: jobB!.id,
        organizationId: owner.organizationId,
      }),
    ).toEqual({ ok: false, reason: "dependencies_not_succeeded" });

    // Rerunning `a` re-queues it and resets `b` and `c` back to PENDING.
    const rerun = await rerunJob(db, {
      jobId: firstClaim.job.id,
      organizationId: owner.organizationId,
    });
    expect(rerun.ok).toBe(true);
    expect(await statuses(pipelineId)).toEqual({
      a: "QUEUED",
      b: "PENDING",
      c: "PENDING",
    });

    const secondClaim = (await claimJob(db, runnerId))!;
    expect(secondClaim.job.id).toBe(firstClaim.job.id);
    expect(secondClaim.job.attempt).toBe(2);
    await finishJob(
      db,
      { attempt: 2, jobId: secondClaim.job.id, runnerId },
      { exitCode: 0, outcome: "SUCCEEDED" },
    );
    expect(await statuses(pipelineId)).toEqual({
      a: "SUCCEEDED",
      b: "QUEUED",
      c: "PENDING",
    });
  });

  test("reruns failed jobs only or an entire finished pipeline", async () => {
    const owner = await tenant();
    const runnerId = await runner(owner.organizationId);
    const { pipelineId } = await trigger(
      owner,
      file({
        a: {},
        b: { needs: ["a"] },
        c: { needs: ["b"] },
      }),
    );

    // Run `a` to SUCCEEDED, then `b` to FAILED (`c` becomes SKIPPED).
    const claimA = (await claimJob(db, runnerId))!;
    await finishJob(
      db,
      { attempt: claimA.job.attempt, jobId: claimA.job.id, runnerId },
      { exitCode: 0, outcome: "SUCCEEDED" },
    );
    const claimB = (await claimJob(db, runnerId))!;
    expect(claimB.job.name).toBe("b");

    // Active pipeline cannot be rerun.
    expect(
      await rerunPipeline(db, {
        organizationId: owner.organizationId,
        pipelineId,
      }),
    ).toEqual({ ok: false, reason: "pipeline_active" });

    await finishJob(
      db,
      { attempt: claimB.job.attempt, jobId: claimB.job.id, runnerId },
      { exitCode: 1, outcome: "FAILED" },
    );
    expect(await statuses(pipelineId)).toEqual({
      a: "SUCCEEDED",
      b: "FAILED",
      c: "SKIPPED",
    });

    // Rerun failed only: keeps `a` SUCCEEDED, queues `b`, resets `c` to PENDING.
    const failedOnly = await rerunPipeline(db, {
      failedOnly: true,
      organizationId: owner.organizationId,
      pipelineId,
    });
    expect(failedOnly.ok).toBe(true);
    expect(await statuses(pipelineId)).toEqual({
      a: "SUCCEEDED",
      b: "QUEUED",
      c: "PENDING",
    });

    // Finish `b` (attempt 2) and `c` (attempt 1) to SUCCEEDED.
    const claimB2 = (await claimJob(db, runnerId))!;
    expect(claimB2.job.attempt).toBe(2);
    await finishJob(
      db,
      { attempt: 2, jobId: claimB2.job.id, runnerId },
      { exitCode: 0, outcome: "SUCCEEDED" },
    );
    const claimC = (await claimJob(db, runnerId))!;
    await finishJob(
      db,
      { attempt: claimC.job.attempt, jobId: claimC.job.id, runnerId },
      { exitCode: 0, outcome: "SUCCEEDED" },
    );

    // Failed-only rerun on a fully succeeded pipeline is rejected.
    expect(
      await rerunPipeline(db, {
        failedOnly: true,
        organizationId: owner.organizationId,
        pipelineId,
      }),
    ).toEqual({ ok: false, reason: "no_failed_jobs" });

    // Full pipeline rerun resets all three jobs and queues root `a`.
    const full = await rerunPipeline(db, {
      failedOnly: false,
      organizationId: owner.organizationId,
      pipelineId,
    });
    expect(full.ok).toBe(true);
    expect(await statuses(pipelineId)).toEqual({
      a: "QUEUED",
      b: "PENDING",
      c: "PENDING",
    });
  });
});

import { createDb, schema } from "@libs/database";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";

import type { Database, Lease } from "./transitions";

import { claimJob } from "./claim";
import { finishJob } from "./leases";
import { createPipeline, rerunJob } from "./pipelines";
import { loadUpstreamArtifacts } from "./runners";

const pgUrl = process.env.TEST_DATABASE_URL;

interface JobSpecInput {
  needs?: string[];
  runs_on?: string[];
}

const makePipeline = (
  jobs: Record<string, JobSpecInput>,
  concurrency?: { cancel_in_progress?: boolean; group?: string },
) =>
  JSON.stringify({
    ...(concurrency ? { concurrency } : {}),
    jobs: Object.fromEntries(
      Object.entries(jobs).map(([name, job]) => [
        name,
        { ...job, steps: [{ image: "alpine", name: "step", run: "true" }] },
      ]),
    ),
    version: 1,
  });

describe.skipIf(!pgUrl)(
  "concurrency auto-cancel & upstream artifacts against PostgreSQL",
  () => {
    let database: ReturnType<typeof createDb>;
    let db: Database;
    const organizations: string[] = [];
    const runners: string[] = [];

    beforeAll(async () => {
      database = createDb(pgUrl!, {}, { max: 20 });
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

    const createTenant = async () => {
      const id = Bun.randomUUIDv7();
      organizations.push(id);
      await db
        .insert(schema.organization)
        .values({ createdAt: new Date(), id, name: id, slug: id });
      const [project] = await db
        .insert(schema.projects)
        .values({ name: "proj-a", organizationId: id, repoUrl: "https://x.test/a" })
        .returning();
      return { organizationId: id, projectId: project!.id };
    };

    const createRunner = async (
      organizationId: string,
      extra: Partial<typeof schema.runners.$inferInsert> = {},
    ) => {
      const [row] = await db
        .insert(schema.runners)
        .values({
          isolationTier: "dind-sysbox",
          name: "runner",
          organizationId,
          provider: "vps",
          scope: "organization",
          tokenHash: Bun.randomUUIDv7(),
          ...extra,
        })
        .returning();
      runners.push(row!.id);
      return row!.id;
    };

    const getPipeline = async (pipelineId: string) => {
      const [row] = await db
        .select()
        .from(schema.pipelines)
        .where(eq(schema.pipelines.id, pipelineId));
      return row!;
    };

    const getJobs = (pipelineId: string) =>
      db
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.pipelineId, pipelineId));

    test("cancels older pending and running pipelines in the same concurrency group while leaving unrelated pipelines untouched", async () => {
      const owner = await createTenant();
      const [otherProject] = await db
        .insert(schema.projects)
        .values({
          name: "proj-b",
          organizationId: owner.organizationId,
          repoUrl: "https://x.test/b",
        })
        .returning();
      const runnerId = await createRunner(owner.organizationId);

      const sourceGroupA = makePipeline(
        { build: {}, deploy: { needs: ["build"] } },
        { cancel_in_progress: true, group: "ci-main" },
      );
      const sourceGroupB = makePipeline(
        { build: {} },
        { cancel_in_progress: true, group: "deploy-prod" },
      );

      // 1. Finished pipeline in the same group must never be modified.
      const finishedRun = await createPipeline(db, {
        ...owner,
        commitSha: "1".repeat(40),
        ref: "refs/heads/main",
        source: makePipeline(
          { build: {} },
          { cancel_in_progress: true, group: "ci-main" },
        ),
        triggerType: "push",
        trust: "trusted",
      });
      const finishedClaim = (await claimJob(db, runnerId))!;
      await finishJob(
        db,
        {
          attempt: finishedClaim.job.attempt,
          jobId: finishedClaim.job.id,
          runnerId,
        },
        { exitCode: 0, outcome: "SUCCEEDED" },
      );
      expect((await getPipeline(finishedRun.pipelineId)).status).toBe(
        "SUCCEEDED",
      );

      // 2. Running pipeline in group A.
      const runningRun = await createPipeline(db, {
        ...owner,
        commitSha: "2".repeat(40),
        ref: "refs/heads/main",
        source: sourceGroupA,
        triggerType: "push",
        trust: "trusted",
      });
      const claimedRunning = (await claimJob(db, runnerId))!;
      expect(claimedRunning.pipeline.id).toBe(runningRun.pipelineId);

      // 3. Pending pipeline in group A (without cancel_in_progress so both are active).
      const pendingRun = await createPipeline(db, {
        ...owner,
        commitSha: "3".repeat(40),
        ref: "refs/heads/main",
        source: makePipeline(
          { build: {} },
          { cancel_in_progress: false, group: "ci-main" },
        ),
        triggerType: "push",
        trust: "trusted",
      });

      // 4. Unrelated pipelines: different group and different project.
      const otherGroupRun = await createPipeline(db, {
        ...owner,
        commitSha: "4".repeat(40),
        ref: "refs/heads/main",
        source: sourceGroupB,
        triggerType: "push",
        trust: "trusted",
      });
      const otherProjectRun = await createPipeline(db, {
        commitSha: "5".repeat(40),
        organizationId: owner.organizationId,
        projectId: otherProject!.id,
        ref: "refs/heads/main",
        source: sourceGroupA,
        triggerType: "push",
        trust: "trusted",
      });

      // 5. New superseding pipeline in group A cancels runningRun + pendingRun only.
      const newest = await createPipeline(db, {
        ...owner,
        commitSha: "6".repeat(40),
        ref: "refs/heads/main",
        source: sourceGroupA,
        triggerType: "push",
        trust: "trusted",
      });

      expect(newest.canceledPipelineIds.toSorted()).toEqual(
        [pendingRun.pipelineId, runningRun.pipelineId].toSorted(),
      );

      // Pending pipeline and its queued job are immediately CANCELED.
      expect((await getPipeline(pendingRun.pipelineId)).status).toBe("CANCELED");
      const pendingJobs = await getJobs(pendingRun.pipelineId);
      expect(pendingJobs.map((j) => j.status)).toEqual(["CANCELED"]);

      // Running pipeline's active job has cancelRequestedAt set, downstream is CANCELED.
      const runningJobs = await getJobs(runningRun.pipelineId);
      const runningBuild = runningJobs.find((j) => j.name === "build")!;
      const runningDeploy = runningJobs.find((j) => j.name === "deploy")!;
      expect(runningBuild.status).toBe("RUNNING");
      expect(runningBuild.cancelRequestedAt).not.toBeNull();
      expect(runningDeploy.status).toBe("CANCELED");

      // Completing the running job as CANCELED marks the superseded pipeline CANCELED.
      await finishJob(
        db,
        {
          attempt: claimedRunning.job.attempt,
          jobId: claimedRunning.job.id,
          runnerId,
        },
        { outcome: "CANCELED" },
      );
      expect((await getPipeline(runningRun.pipelineId)).status).toBe("CANCELED");

      // Untouched pipelines remain intact.
      expect((await getPipeline(finishedRun.pipelineId)).status).toBe(
        "SUCCEEDED",
      );
      expect((await getPipeline(otherGroupRun.pipelineId)).status).toBe(
        "PENDING",
      );
      expect((await getPipeline(otherProjectRun.pipelineId)).status).toBe(
        "PENDING",
      );
      expect((await getPipeline(newest.pipelineId)).status).toBe("PENDING");
    });

    test("isolates untrusted PR concurrency groups from trusted branches and from other PRs", async () => {
      const owner = await createTenant();
      const source = makePipeline(
        { test: {} },
        { cancel_in_progress: true, group: "shared-group" },
      );

      const trusted = await createPipeline(db, {
        ...owner,
        commitSha: "a".repeat(40),
        ref: "refs/heads/main",
        source,
        triggerType: "push",
        trust: "trusted",
      });
      expect((await getPipeline(trusted.pipelineId)).concurrencyGroup).toBe(
        "shared-group",
      );

      // Untrusted PR #42 with the exact same group name must NOT cancel trusted main.
      const pr42First = await createPipeline(db, {
        ...owner,
        commitSha: "b".repeat(40),
        pullRequestNumber: 42,
        ref: "refs/pull/42/merge",
        source,
        triggerType: "pull_request",
        trust: "untrusted",
      });
      expect(pr42First.canceledPipelineIds).toEqual([]);
      expect((await getPipeline(pr42First.pipelineId)).concurrencyGroup).toBe(
        "untrusted:pr-42:shared-group",
      );
      expect((await getPipeline(trusted.pipelineId)).status).toBe("PENDING");

      // Untrusted PR #43 must NOT cancel PR #42 or trusted main.
      const pr43 = await createPipeline(db, {
        ...owner,
        commitSha: "c".repeat(40),
        pullRequestNumber: 43,
        ref: "refs/pull/43/merge",
        source,
        triggerType: "pull_request",
        trust: "untrusted",
      });
      expect(pr43.canceledPipelineIds).toEqual([]);
      expect((await getPipeline(pr42First.pipelineId)).status).toBe("PENDING");
      expect((await getPipeline(trusted.pipelineId)).status).toBe("PENDING");

      // A new push to untrusted PR #42 DOES cancel the earlier PR #42 run only.
      const pr42Second = await createPipeline(db, {
        ...owner,
        commitSha: "d".repeat(40),
        pullRequestNumber: 42,
        ref: "refs/pull/42/merge",
        source,
        triggerType: "pull_request",
        trust: "untrusted",
      });
      expect(pr42Second.canceledPipelineIds).toEqual([pr42First.pipelineId]);
      expect((await getPipeline(pr42First.pipelineId)).status).toBe("CANCELED");
      expect((await getPipeline(pr43.pipelineId)).status).toBe("PENDING");
      expect((await getPipeline(trusted.pipelineId)).status).toBe("PENDING");
    });

    test("handles concurrent racing triggers in the same concurrency group without deadlocking", async () => {
      const owner = await createTenant();
      const source = makePipeline(
        { build: {} },
        { cancel_in_progress: true, group: "race-group" },
      );

      const results = await Promise.all(
        [1, 2, 3, 4].map((idx) =>
          createPipeline(db, {
            ...owner,
            commitSha: String(idx).repeat(40),
            ref: "refs/heads/main",
            source,
            triggerType: "push",
            trust: "trusted",
          }),
        ),
      );

      const rows = await db
        .select({ id: schema.pipelines.id, status: schema.pipelines.status })
        .from(schema.pipelines)
        .where(
          inArray(
            schema.pipelines.id,
            results.map((r) => r.pipelineId),
          ),
        );

      expect(rows).toHaveLength(4);
      const activeCount = rows.filter((r) => r.status === "PENDING").length;
      const canceledCount = rows.filter((r) => r.status === "CANCELED").length;
      expect(activeCount).toBeGreaterThanOrEqual(1);
      expect(activeCount + canceledCount).toBe(4);
    });

    test("loadUpstreamArtifacts returns only latest attempts of direct parent jobs and enforces tenant scope", async () => {
      const owner = await createTenant();
      const otherOrg = await createTenant();
      const runnerId = await createRunner(owner.organizationId);

      const { pipelineId } = await createPipeline(db, {
        ...owner,
        commitSha: "e".repeat(40),
        ref: "refs/heads/main",
        source: makePipeline({
          "build-a": {},
          "build-b": {},
          lint: {},
          package: { needs: ["build-a", "build-b"] },
        }),
        triggerType: "push",
        trust: "trusted",
      });

      // Claim and finish build-a, build-b, and lint (attempt 1 each).
      const claimedByName = new Map<string, { id: string; lease: Lease }>();
      for (let i = 0; i < 3; i += 1) {
        const claimed = (await claimJob(db, runnerId))!;
        const lease: Lease = {
          attempt: claimed.job.attempt,
          jobId: claimed.job.id,
          runnerId,
        };
        claimedByName.set(claimed.job.name, { id: claimed.job.id, lease });

        await db.insert(schema.artifacts).values({
          attempt: claimed.job.attempt,
          jobId: claimed.job.id,
          name: `${claimed.job.name}-v1.tar`,
          objectKey: `${owner.organizationId}/${owner.projectId}/artifacts/${claimed.job.id}/1/${claimed.job.name}-v1.tar`,
          organizationId: owner.organizationId,
          sizeBytes: 100,
        });

        await finishJob(db, lease, {
          exitCode: claimed.job.name === "build-a" ? 1 : 0,
          outcome: claimed.job.name === "build-a" ? "FAILED" : "SUCCEEDED",
        });
      }

      // Rerun build-a so attempt 2 uploads a fresh artifact and succeeds.
      const buildAId = claimedByName.get("build-a")!.id;
      const rerun = await rerunJob(db, {
        jobId: buildAId,
        organizationId: owner.organizationId,
      });
      expect(rerun.ok).toBe(true);

      const buildA2 = (await claimJob(db, runnerId))!;
      expect(buildA2.job.id).toBe(buildAId);
      expect(buildA2.job.attempt).toBe(2);
      await db.insert(schema.artifacts).values({
        attempt: 2,
        jobId: buildAId,
        name: "build-a-v2.tar",
        objectKey: `${owner.organizationId}/${owner.projectId}/artifacts/${buildAId}/2/build-a-v2.tar`,
        organizationId: owner.organizationId,
        sizeBytes: 250,
      });
      await finishJob(
        db,
        { attempt: 2, jobId: buildAId, runnerId },
        { exitCode: 0, outcome: "SUCCEEDED" },
      );

      const allJobs = await getJobs(pipelineId);
      const packageJob = allJobs.find((j) => j.name === "package")!;

      // Default (downloadArtifacts: true): only latest attempts of direct parents (excludes build-a v1 and lint).
      const allUpstream = await loadUpstreamArtifacts(db, {
        downloadArtifacts: true,
        jobId: packageJob.id,
        organizationId: owner.organizationId,
        pipelineId,
      });
      expect(
        allUpstream.map((a) => ({
          jobName: a.jobName,
          name: a.name,
          sizeBytes: a.sizeBytes,
        })),
      ).toEqual([
        { jobName: "build-a", name: "build-a-v2.tar", sizeBytes: 250 },
        { jobName: "build-b", name: "build-b-v1.tar", sizeBytes: 100 },
      ]);

      // Subset filter by parent job name.
      const onlyBuildA = await loadUpstreamArtifacts(db, {
        downloadArtifacts: ["build-a"],
        jobId: packageJob.id,
        organizationId: owner.organizationId,
        pipelineId,
      });
      expect(onlyBuildA.map((a) => a.name)).toEqual(["build-a-v2.tar"]);

      // Disabled or empty filter returns nothing.
      expect(
        await loadUpstreamArtifacts(db, {
          downloadArtifacts: false,
          jobId: packageJob.id,
          organizationId: owner.organizationId,
          pipelineId,
        }),
      ).toEqual([]);
      expect(
        await loadUpstreamArtifacts(db, {
          downloadArtifacts: [],
          jobId: packageJob.id,
          organizationId: owner.organizationId,
          pipelineId,
        }),
      ).toEqual([]);

      // Wrong organizationId returns nothing.
      expect(
        await loadUpstreamArtifacts(db, {
          downloadArtifacts: true,
          jobId: packageJob.id,
          organizationId: otherOrg.organizationId,
          pipelineId,
        }),
      ).toEqual([]);
    });
  },
);

// oxlint-disable max-lines-per-function
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";

import { createDb } from "../client";
import * as schema from "./index";

const url = process.env.TEST_DATABASE_URL;

const connect = (connectionString: string) => createDb(connectionString, {});

describe.skipIf(!url)("CI schema constraints", () => {
  let database: ReturnType<typeof connect>;
  let db: ReturnType<typeof connect>["client"];
  const orgA = Bun.randomUUIDv7();
  const orgB = Bun.randomUUIDv7();

  const insertProject = async (organizationId: string) => {
    const [project] = await db
      .insert(schema.projects)
      .values({
        name: Bun.randomUUIDv7(),
        organizationId,
        repoUrl: "https://example.com/repo.git",
      })
      .returning();
    return project!;
  };

  const insertPipeline = async (organizationId: string, projectId: string) => {
    const [pipeline] = await db
      .insert(schema.pipelines)
      .values({
        commitSha: "0".repeat(40),
        organizationId,
        projectId,
        ref: "refs/heads/main",
        triggerType: "manual",
      })
      .returning();
    return pipeline!;
  };

  const jobValues = (organizationId: string, pipelineId: string) => ({
    name: Bun.randomUUIDv7(),
    organizationId,
    pipelineId,
    requiredTags: ["os:linux"],
    spec: { artifactPaths: [], secrets: [], steps: [] },
  });

  const insertJob = async (organizationId: string) => {
    const project = await insertProject(organizationId);
    const pipeline = await insertPipeline(organizationId, project.id);
    const [job] = await db
      .insert(schema.jobs)
      .values(jobValues(organizationId, pipeline.id))
      .returning();
    return job!;
  };

  const expectViolation = async (query: PromiseLike<unknown>, name: string) => {
    const error = await Promise.resolve(query).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toHaveProperty("cause.constraint", name);
  };

  beforeAll(async () => {
    database = connect(url!);
    db = database.client;
    await migrate(db, {
      migrationsFolder: `${import.meta.dir}/../../migrations`,
    });
    await db.insert(schema.organization).values(
      [orgA, orgB].map((id) => ({
        createdAt: new Date(),
        id,
        name: id,
        slug: id,
      })),
    );
  });

  afterAll(async () => {
    await db
      .delete(schema.organization)
      .where(inArray(schema.organization.id, [orgA, orgB]));
    await database.close();
  });

  test("generates ids and safe defaults in the database", async () => {
    const job = await insertJob(orgA);
    const [pipeline] = await db
      .select()
      .from(schema.pipelines)
      .where(eq(schema.pipelines.id, job.pipelineId));

    expect(job.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(job.status).toBe("PENDING");
    expect(job.requiredTags).toEqual(["os:linux"]);
    expect(job.spec).toEqual({ artifactPaths: [], secrets: [], steps: [] });
    expect(pipeline!.trust).toBe("untrusted");
  });

  test("matches jobs to runners by label containment", async () => {
    const job = await insertJob(orgA);
    const matches = async (labels: string) => {
      const rows = await db.execute(
        sql`SELECT id FROM jobs WHERE id = ${job.id} AND required_tags <@ ${labels}::text[]`,
      );
      return rows.length === 1;
    };

    expect(await matches("{os:linux,arch:amd64}")).toBe(true);
    expect(await matches("{os:darwin}")).toBe(false);
  });

  test("rejects a pipeline in another organization's project", async () => {
    const project = await insertProject(orgA);
    await expectViolation(
      insertPipeline(orgB, project.id),
      "pipelines_project_fk",
    );
  });

  test("rejects a job in another organization's pipeline", async () => {
    const project = await insertProject(orgA);
    const pipeline = await insertPipeline(orgA, project.id);
    await expectViolation(
      db.insert(schema.jobs).values(jobValues(orgB, pipeline.id)),
      "jobs_pipeline_fk",
    );
  });

  test("rejects a secret in another organization's project", async () => {
    const project = await insertProject(orgA);
    await expectViolation(
      db.insert(schema.secrets).values({
        authTag: "tag",
        ciphertext: "ciphertext",
        iv: "iv",
        kekVersion: 1,
        key: "TOKEN",
        organizationId: orgB,
        projectId: project.id,
        wrappedDek: "dek",
      }),
      "secrets_project_fk",
    );
  });

  test("rejects a dependency across pipelines", async () => {
    const job = await insertJob(orgA);
    const other = await insertJob(orgA);
    await expectViolation(
      db.insert(schema.jobDependencies).values({
        dependsOnJobId: other.id,
        jobId: job.id,
        organizationId: orgA,
        pipelineId: job.pipelineId,
      }),
      "job_dependencies_depends_on_fk",
    );
  });

  test("rejects a running job without a lease", async () => {
    const job = await insertJob(orgA);
    await expectViolation(
      db
        .update(schema.jobs)
        .set({ status: "RUNNING" })
        .where(eq(schema.jobs.id, job.id)),
      "jobs_running_has_lease",
    );
  });

  test("allows an organization-less runner only at global scope", async () => {
    await expectViolation(
      db.insert(schema.runners).values({
        isolationTier: "dind-sysbox",
        name: "orphan",
        provider: "vps",
        scope: "organization",
        tokenHash: Bun.randomUUIDv7(),
      }),
      "runners_scope_organization",
    );
  });

  test("deletes an organization's whole CI tree", async () => {
    const organizationId = Bun.randomUUIDv7();
    await db.insert(schema.organization).values({
      createdAt: new Date(),
      id: organizationId,
      name: organizationId,
      slug: organizationId,
    });
    const [installation] = await db
      .insert(schema.scmInstallations)
      .values({
        accountLogin: "acme",
        installationId: Date.now(),
        organizationId,
      })
      .returning();
    const job = await insertJob(organizationId);
    await db
      .update(schema.projects)
      .set({
        scmInstallationId: installation!.id,
      })
      .where(eq(schema.projects.organizationId, organizationId));

    await db
      .delete(schema.organization)
      .where(eq(schema.organization.id, organizationId));

    const rows = await db
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.id, job.id));
    expect(rows).toHaveLength(0);
  });
});

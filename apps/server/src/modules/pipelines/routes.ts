import { db } from "@deps/db";
import { requireGitHub } from "@deps/github";
import { redis } from "@deps/redis";
import { cancelPipeline, rerunPipeline, triggerManually } from "@libs/ci";
import { schema } from "@libs/database";
import { publishJobWakeup } from "@libs/storage";
import { and, asc, desc, eq } from "drizzle-orm";
import Elysia from "elysia";
import z from "zod";

import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from "../../libs/errors";
import { access } from "../../plugins/access";
import { findProject } from "../projects/routes";

const { jobDependencies, jobs, pipelines } = schema;

const projectParams = z.object({ projectId: z.uuid() });
const pipelineParams = z.object({ pipelineId: z.uuid() });

const columns = {
  commitSha: pipelines.commitSha,
  createdAt: pipelines.createdAt,
  error: pipelines.error,
  finishedAt: pipelines.finishedAt,
  id: pipelines.id,
  projectId: pipelines.projectId,
  ref: pipelines.ref,
  status: pipelines.status,
  triggerType: pipelines.triggerType,
  trust: pipelines.trust,
};

const REJECTIONS = {
  installation_suspended: new BadRequestError(
    "The GitHub App installation is suspended",
  ),
  no_pipeline_file: new BadRequestError("The ref has no pipeline file"),
  project_not_found: new NotFoundError("Project not found"),
  ref_not_found: new BadRequestError("No such branch or tag"),
};

const RERUN_PIPELINE_CONFLICTS = {
  no_failed_jobs: "All jobs in this pipeline already succeeded",
  no_jobs: "Pipeline has no jobs to rerun",
  pipeline_active: "Pipeline is still active; wait or cancel before rerunning",
} as const;

export const pipelineRoutes = new Elysia({ name: "pipelines" })
  .use(access)
  .get(
    "/projects/:projectId/pipelines",
    { orgPermission: { pipeline: ["read"] }, params: projectParams },
    async ({ organizationId, params }) => {
      await findProject(organizationId, params.projectId);
      return db.client
        .select(columns)
        .from(pipelines)
        .where(eq(pipelines.projectId, params.projectId))
        .orderBy(desc(pipelines.createdAt))
        .limit(50);
    },
  )
  .post(
    "/projects/:projectId/pipelines",
    {
      body: z.strictObject({
        ref: z
          .string()
          .max(255)
          .regex(/^refs\/(heads|tags)\/./)
          .optional(),
      }),
      orgPermission: { pipeline: ["trigger"] },
      params: projectParams,
    },
    async ({ body, organizationId, params, set, userId }) => {
      const result = await triggerManually(db.client, requireGitHub().client, {
        organizationId,
        projectId: params.projectId,
        ref: body.ref,
        userId,
      });
      if (!result.ok) {
        throw REJECTIONS[result.reason];
      }
      if (result.queued.length > 0) {
        await publishJobWakeup(redis, organizationId);
      }
      set.status = 201;
      return { error: result.error, id: result.pipelineId };
    },
  )
  .get(
    "/pipelines/:pipelineId",
    { orgPermission: { pipeline: ["read"] }, params: pipelineParams },
    async ({ organizationId, params }) => {
      const [pipeline] = await db.client
        .select(columns)
        .from(pipelines)
        .where(
          and(
            eq(pipelines.id, params.pipelineId),
            eq(pipelines.organizationId, organizationId),
          ),
        );
      if (!pipeline) {
        throw new NotFoundError("Pipeline not found");
      }
      const [found, dependencies] = await Promise.all([
        db.client
          .select({
            attempt: jobs.attempt,
            finishedAt: jobs.finishedAt,
            id: jobs.id,
            name: jobs.name,
            queuedAt: jobs.queuedAt,
            requiredTags: jobs.requiredTags,
            startedAt: jobs.startedAt,
            status: jobs.status,
          })
          .from(jobs)
          .where(eq(jobs.pipelineId, pipeline.id))
          .orderBy(asc(jobs.name)),
        db.client
          .select({
            dependsOnJobId: jobDependencies.dependsOnJobId,
            jobId: jobDependencies.jobId,
          })
          .from(jobDependencies)
          .where(eq(jobDependencies.pipelineId, pipeline.id)),
      ]);
      return { ...pipeline, dependencies, jobs: found };
    },
  )
  .post(
    "/pipelines/:pipelineId/cancel",
    { orgPermission: { pipeline: ["cancel"] }, params: pipelineParams },
    async ({ organizationId, params, set }) => {
      const found = await cancelPipeline(db.client, {
        organizationId,
        pipelineId: params.pipelineId,
      });
      if (!found) {
        throw new NotFoundError("Pipeline not found");
      }
      set.status = 202;
    },
  )
  .post(
    "/pipelines/:pipelineId/rerun",
    {
      body: z
        .strictObject({
          failedOnly: z.boolean().optional(),
        })
        .optional(),
      orgPermission: { pipeline: ["trigger"] },
      params: pipelineParams,
    },
    async ({ body, organizationId, params, set }) => {
      const result = await rerunPipeline(db.client, {
        failedOnly: body?.failedOnly ?? false,
        organizationId,
        pipelineId: params.pipelineId,
      });
      if (!result.ok) {
        if (result.reason === "not_found") {
          throw new NotFoundError("Pipeline not found");
        }
        throw new ConflictError(RERUN_PIPELINE_CONFLICTS[result.reason]);
      }
      if (result.queued.length > 0) {
        await publishJobWakeup(redis, organizationId);
      }
      set.status = 202;
      return {
        pipelineId: result.pipelineId,
        queued: result.queued,
        resetJobIds: result.resetJobIds,
      };
    },
  );

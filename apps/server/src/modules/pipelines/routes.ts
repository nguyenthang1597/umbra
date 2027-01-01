import { db } from "@deps/db";
import { requireGitHub } from "@deps/github";
import { redis } from "@deps/redis";
import { cancelPipeline, rerunPipeline, triggerManually } from "@libs/ci";
import { schema } from "@libs/database";
import {
  publishJobWakeup,
  publishNotificationWakeup,
  publishReportWakeup,
} from "@libs/storage";
import { and, asc, desc, eq, lt, or } from "drizzle-orm";
import Elysia from "elysia";
import z from "zod";

import { recordAudit } from "../../libs/audit";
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
const listPipelinesQuery = z.object({
  before: z.iso.datetime().optional(),
  branch: z.string().min(1).max(255).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  status: z
    .enum(["PENDING", "RUNNING", "SUCCEEDED", "FAILED", "CANCELED"])
    .optional(),
  triggerType: z.enum(["manual", "push", "pull_request"]).optional(),
});

const columns = {
  commitSha: pipelines.commitSha,
  concurrencyGroup: pipelines.concurrencyGroup,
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
    {
      orgPermission: { pipeline: ["read"] },
      params: projectParams,
      query: listPipelinesQuery,
    },
    async ({ organizationId, params, query }) => {
      await findProject(organizationId, params.projectId);
      const conditions = [eq(pipelines.projectId, params.projectId)];
      if (query.status) {
        conditions.push(eq(pipelines.status, query.status));
      }
      if (query.triggerType) {
        conditions.push(eq(pipelines.triggerType, query.triggerType));
      }
      if (query.branch) {
        const trimmed = query.branch.trim();
        conditions.push(
          or(
            eq(pipelines.ref, trimmed),
            eq(pipelines.ref, `refs/heads/${trimmed}`),
            eq(pipelines.ref, `refs/tags/${trimmed}`),
          )!,
        );
      }
      if (query.before) {
        conditions.push(lt(pipelines.createdAt, new Date(query.before)));
      }
      return db.client
        .select(columns)
        .from(pipelines)
        .where(and(...conditions))
        .orderBy(desc(pipelines.createdAt))
        .limit(query.limit);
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
    async ({ body, organizationId, params, request, set, userId }) => {
      const result = await triggerManually(db.client, requireGitHub().client, {
        organizationId,
        projectId: params.projectId,
        ref: body.ref,
        userId,
      });
      if (!result.ok) {
        throw REJECTIONS[result.reason];
      }
      const wakeups: Promise<boolean>[] = [
        publishReportWakeup(redis),
        publishNotificationWakeup(redis),
      ];
      if (result.queued.length > 0) {
        wakeups.push(publishJobWakeup(redis, organizationId));
      }
      await Promise.all(wakeups);
      await recordAudit(request, {
        action: "pipeline.trigger",
        actorUserId: userId,
        metadata: { projectId: params.projectId, ref: body.ref ?? null },
        organizationId,
        resourceId: result.pipelineId,
        resourceType: "pipeline",
      });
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
    async ({ organizationId, params, request, set, userId }) => {
      const found = await cancelPipeline(db.client, {
        organizationId,
        pipelineId: params.pipelineId,
      });
      if (!found) {
        throw new NotFoundError("Pipeline not found");
      }
      await Promise.all([
        publishReportWakeup(redis),
        publishNotificationWakeup(redis),
      ]);
      await recordAudit(request, {
        action: "pipeline.cancel",
        actorUserId: userId,
        organizationId,
        resourceId: params.pipelineId,
        resourceType: "pipeline",
      });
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
    async ({ body, organizationId, params, request, set, userId }) => {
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
      const wakeups: Promise<boolean>[] = [publishReportWakeup(redis)];
      if (result.queued.length > 0) {
        wakeups.push(publishJobWakeup(redis, organizationId));
      }
      await Promise.all(wakeups);
      await recordAudit(request, {
        action: "pipeline.rerun",
        actorUserId: userId,
        metadata: { failedOnly: body?.failedOnly ?? false },
        organizationId,
        resourceId: result.pipelineId,
        resourceType: "pipeline",
      });
      set.status = 202;
      return {
        pipelineId: result.pipelineId,
        queued: result.queued,
        resetJobIds: result.resetJobIds,
      };
    },
  );

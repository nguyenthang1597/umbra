import { db } from "@deps/db";
import { requireGitHub } from "@deps/github";
import { requireObjectStore } from "@deps/storage";
import { deleteProjectCache, listProjectCaches } from "@libs/ci";
import { schema } from "@libs/database";
import { and, asc, eq } from "drizzle-orm";
import Elysia from "elysia";
import z from "zod";

import { recordAudit } from "../../libs/audit";
import {
  BadRequestError,
  ConflictError,
  isUniqueViolation,
  NotFoundError,
} from "../../libs/errors";
import { access } from "../../plugins/access";

const { projects, scmInstallations } = schema;

const name = z.string().trim().min(1).max(100);
const projectParams = z.object({ projectId: z.uuid() });
const cacheParams = z.object({ cacheId: z.uuid(), projectId: z.uuid() });

const columns = {
  createdAt: projects.createdAt,
  defaultBranch: projects.defaultBranch,
  id: projects.id,
  name: projects.name,
  repoUrl: projects.repoUrl,
  updatedAt: projects.updatedAt,
};

const inOrganization = (organizationId: string, projectId: string) =>
  and(eq(projects.organizationId, organizationId), eq(projects.id, projectId));

export const findProject = async (
  organizationId: string,
  projectId: string,
) => {
  const [project] = await db.client
    .select(columns)
    .from(projects)
    .where(inOrganization(organizationId, projectId));
  if (!project) {
    throw new NotFoundError("Project not found");
  }
  return project;
};

const nameTaken = (error: unknown): never => {
  if (isUniqueViolation(error)) {
    throw new ConflictError("A project with this name already exists");
  }
  throw error;
};

export const projectRoutes = new Elysia({
  name: "projects",
  prefix: "/projects",
})
  .use(access)
  .get("/", { orgPermission: { project: ["read"] } }, ({ organizationId }) =>
    db.client
      .select(columns)
      .from(projects)
      .where(eq(projects.organizationId, organizationId))
      .orderBy(asc(projects.name)),
  )
  .post(
    "/",
    {
      body: z.strictObject({
        installationId: z.uuid(),
        name,
        repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
      }),
      orgPermission: { project: ["create"] },
    },
    async ({ body, organizationId, request, set, userId }) => {
      const [installation] = await db.client
        .select()
        .from(scmInstallations)
        .where(
          and(
            eq(scmInstallations.id, body.installationId),
            eq(scmInstallations.organizationId, organizationId),
          ),
        );
      if (!installation) {
        throw new NotFoundError("Installation not found");
      }
      if (installation.suspendedAt !== null) {
        throw new BadRequestError("The GitHub App installation is suspended");
      }
      const repository = await requireGitHub().client.findRepository(
        installation.installationId,
        body.repository,
      );
      if (!repository) {
        throw new BadRequestError(
          "The app installation does not cover this repository",
        );
      }

      const [project] = await db.client
        .insert(projects)
        .values({
          defaultBranch: repository.defaultBranch,
          name: body.name,
          organizationId,
          repoUrl: repository.cloneUrl,
          repositoryId: repository.id,
          scmInstallationId: installation.id,
        })
        .returning(columns)
        .catch(nameTaken);
      await recordAudit(request, {
        action: "project.create",
        actorUserId: userId,
        metadata: { name: project!.name, repoUrl: project!.repoUrl },
        organizationId,
        resourceId: project!.id,
        resourceType: "project",
      });
      set.status = 201;
      return project;
    },
  )
  .get(
    "/:projectId",
    { orgPermission: { project: ["read"] }, params: projectParams },
    ({ organizationId, params }) =>
      findProject(organizationId, params.projectId),
  )
  .patch(
    "/:projectId",
    {
      body: z
        .strictObject({
          defaultBranch: z.string().min(1).max(255).optional(),
          name: name.optional(),
        })
        .refine(
          (body) => Object.values(body).some((value) => value !== undefined),
          "Nothing to change",
        ),
      orgPermission: { project: ["update"] },
      params: projectParams,
    },
    async ({ body, organizationId, params, request, userId }) => {
      const [project] = await db.client
        .update(projects)
        .set(body)
        .where(inOrganization(organizationId, params.projectId))
        .returning(columns)
        .catch(nameTaken);
      if (!project) {
        throw new NotFoundError("Project not found");
      }
      await recordAudit(request, {
        action: "project.update",
        actorUserId: userId,
        metadata: body,
        organizationId,
        resourceId: project.id,
        resourceType: "project",
      });
      return project;
    },
  )
  .delete(
    "/:projectId",
    { orgPermission: { project: ["delete"] }, params: projectParams },
    async ({ organizationId, params, request, set, userId }) => {
      const deleted = await db.client
        .delete(projects)
        .where(inOrganization(organizationId, params.projectId))
        .returning({ id: projects.id });
      if (deleted.length === 0) {
        throw new NotFoundError("Project not found");
      }
      await recordAudit(request, {
        action: "project.delete",
        actorUserId: userId,
        organizationId,
        resourceId: params.projectId,
        resourceType: "project",
      });
      set.status = 204;
    },
  )
  .get(
    "/:projectId/caches",
    { orgPermission: { project: ["read"] }, params: projectParams },
    async ({ organizationId, params }) => {
      await findProject(organizationId, params.projectId);
      return listProjectCaches(db.client, {
        organizationId,
        projectId: params.projectId,
      });
    },
  )
  .delete(
    "/:projectId/caches/:cacheId",
    { orgPermission: { project: ["update"] }, params: cacheParams },
    async ({ organizationId, params, request, set, userId }) => {
      await findProject(organizationId, params.projectId);
      const objectKey = await deleteProjectCache(db.client, {
        cacheId: params.cacheId,
        organizationId,
        projectId: params.projectId,
      });
      if (!objectKey) {
        throw new NotFoundError("Cache entry not found");
      }
      try {
        await requireObjectStore().deleteObject(objectKey);
      } catch {
        // Object may already be absent or storage unconfigured in local dev.
      }
      await recordAudit(request, {
        action: "cache.delete",
        actorUserId: userId,
        metadata: { projectId: params.projectId },
        organizationId,
        resourceId: params.cacheId,
        resourceType: "cache",
      });
      set.status = 204;
    },
  );

import { config } from "@config";
import { db } from "@deps/db";
import { encryptSecret, type SecretScope } from "@libs/ci";
import { schema } from "@libs/database";
import { and, asc, eq } from "drizzle-orm";
import Elysia from "elysia";
import z from "zod";

import { recordAudit } from "../../libs/audit";
import {
  ConflictError,
  isUniqueViolation,
  NotFoundError,
} from "../../libs/errors";
import { access } from "../../plugins/access";
import { findProject } from "./routes";

const { secrets } = schema;

const key = z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/);
const value = z.string().min(1).max(65_536);
const projectParams = z.object({ projectId: z.uuid() });
const secretParams = z.object({ key, projectId: z.uuid() });

// Values go in and never come back out of this API.
const metadata = {
  createdAt: secrets.createdAt,
  key: secrets.key,
  updatedAt: secrets.updatedAt,
};

const matching = (scope: SecretScope) =>
  and(
    eq(secrets.organizationId, scope.organizationId),
    eq(secrets.projectId, scope.projectId),
    eq(secrets.key, scope.key),
  );

const encrypt = (plaintext: string, scope: SecretScope) =>
  encryptSecret(plaintext, scope, config.keyring);

export const secretRoutes = new Elysia({
  name: "secrets",
  prefix: "/projects/:projectId/secrets",
})
  .use(access)
  .get(
    "/",
    { orgPermission: { secret: ["read-meta"] }, params: projectParams },
    async ({ organizationId, params }) => {
      await findProject(organizationId, params.projectId);
      return db.client
        .select(metadata)
        .from(secrets)
        .where(eq(secrets.projectId, params.projectId))
        .orderBy(asc(secrets.key));
    },
  )
  .post(
    "/",
    {
      body: z.strictObject({ key, value }),
      orgPermission: { secret: ["create"] },
      params: projectParams,
    },
    async ({ body, organizationId, params, request, set, userId }) => {
      await findProject(organizationId, params.projectId);
      const scope = {
        key: body.key,
        organizationId,
        projectId: params.projectId,
      };
      const [created] = await db.client
        .insert(secrets)
        .values({
          ...scope,
          ...encrypt(body.value, scope),
          createdByUserId: userId,
        })
        .returning(metadata)
        .catch((error) => {
          if (isUniqueViolation(error)) {
            throw new ConflictError("This secret already exists");
          }
          throw error;
        });
      await recordAudit(request, {
        action: "secret.create",
        actorUserId: userId,
        metadata: { key: body.key, projectId: params.projectId },
        organizationId,
        resourceId: body.key,
        resourceType: "secret",
      });
      set.status = 201;
      return created;
    },
  )
  .put(
    "/:key",
    {
      body: z.strictObject({ value }),
      orgPermission: { secret: ["rotate"] },
      params: secretParams,
    },
    async ({ body, organizationId, params, request, userId }) => {
      const scope = { ...params, organizationId };
      const [rotated] = await db.client
        .update(secrets)
        .set(encrypt(body.value, scope))
        .where(matching(scope))
        .returning(metadata);
      if (!rotated) {
        throw new NotFoundError("Secret not found");
      }
      await recordAudit(request, {
        action: "secret.rotate",
        actorUserId: userId,
        metadata: { key: params.key, projectId: params.projectId },
        organizationId,
        resourceId: params.key,
        resourceType: "secret",
      });
      return rotated;
    },
  )
  .delete(
    "/:key",
    { orgPermission: { secret: ["delete"] }, params: secretParams },
    async ({ organizationId, params, request, set, userId }) => {
      const deleted = await db.client
        .delete(secrets)
        .where(matching({ ...params, organizationId }))
        .returning({ id: secrets.id });
      if (deleted.length === 0) {
        throw new NotFoundError("Secret not found");
      }
      await recordAudit(request, {
        action: "secret.delete",
        actorUserId: userId,
        metadata: { key: params.key, projectId: params.projectId },
        organizationId,
        resourceId: params.key,
        resourceType: "secret",
      });
      set.status = 204;
    },
  );

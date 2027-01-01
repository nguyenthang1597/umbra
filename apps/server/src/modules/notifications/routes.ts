import { config } from "@config";
import { db } from "@deps/db";
import { redis } from "@deps/redis";
import {
  createNotificationChannel,
  deleteNotificationChannel,
  enqueueTestNotification,
  listChannelDeliveries,
  listNotificationChannels,
  NOTIFICATION_EVENTS,
  updateNotificationChannel,
  validateWebhookUrl,
} from "@libs/ci";
import { publishNotificationWakeup } from "@libs/storage";
import Elysia from "elysia";
import z from "zod";

import { recordAudit } from "../../libs/audit";
import { BadRequestError, NotFoundError } from "../../libs/errors";
import { access } from "../../plugins/access";
import { findProject } from "../projects/routes";

const channelParams = z.object({ channelId: z.uuid() });
const eventEnum = z.enum(NOTIFICATION_EVENTS);
const kindEnum = z.enum(["webhook", "slack", "discord"]);

const createChannelBody = z.strictObject({
  enabled: z.boolean().optional(),
  events: z
    .array(eventEnum)
    .min(1)
    .max(NOTIFICATION_EVENTS.length)
    .default(["pipeline.failed", "pipeline.recovered"]),
  kind: kindEnum,
  name: z.string().trim().min(1).max(100),
  projectId: z.uuid().nullable().optional(),
  secret: z.string().min(1).max(256).optional(),
  url: z.url().max(2048),
});

const updateChannelBody = z
  .strictObject({
    enabled: z.boolean().optional(),
    events: z.array(eventEnum).min(1).max(NOTIFICATION_EVENTS.length).optional(),
    name: z.string().trim().min(1).max(100).optional(),
    secret: z.string().min(1).max(256).nullable().optional(),
    url: z.url().max(2048).optional(),
  })
  .refine(
    (body) => Object.values(body).some((value) => value !== undefined),
    "Nothing to change",
  );

const assertSafeUrl = async (url: string) => {
  const checked = await validateWebhookUrl(url, {
    allowPrivate: config.allowPrivateWebhookUrls,
  });
  if (!checked.ok) {
    throw new BadRequestError(checked.error);
  }
};

export const notificationRoutes = new Elysia({
  name: "notifications",
  prefix: "/notifications",
})
  .use(access)
  .get(
    "/channels",
    { orgPermission: { notification: ["read"] } },
    ({ organizationId }) => listNotificationChannels(db.client, organizationId),
  )
  .post(
    "/channels",
    {
      body: createChannelBody,
      orgPermission: { notification: ["manage"] },
    },
    async ({ body, organizationId, request, set, userId }) => {
      if (body.projectId) {
        await findProject(organizationId, body.projectId);
      }
      await assertSafeUrl(body.url);
      const created = await createNotificationChannel(
        db.client,
        {
          enabled: body.enabled,
          events: body.events,
          kind: body.kind,
          name: body.name,
          organizationId,
          projectId: body.projectId ?? null,
          secret: body.secret,
          url: body.url,
        },
        config.keyring,
      );
      await recordAudit(request, {
        action: "notification.create",
        actorUserId: userId,
        metadata: {
          events: created.events,
          kind: created.kind,
          name: created.name,
          projectId: created.projectId,
        },
        organizationId,
        resourceId: created.id,
        resourceType: "notification",
      });
      set.status = 201;
      return created;
    },
  )
  .patch(
    "/channels/:channelId",
    {
      body: updateChannelBody,
      orgPermission: { notification: ["manage"] },
      params: channelParams,
    },
    async ({ body, organizationId, params, request, userId }) => {
      if (body.url) {
        await assertSafeUrl(body.url);
      }
      const updated = await updateNotificationChannel(
        db.client,
        {
          channelId: params.channelId,
          enabled: body.enabled,
          events: body.events,
          name: body.name,
          organizationId,
          secret: body.secret,
          url: body.url,
        },
        config.keyring,
      );
      if (!updated) {
        throw new NotFoundError("Notification channel not found");
      }
      await recordAudit(request, {
        action: "notification.update",
        actorUserId: userId,
        metadata: {
          enabled: updated.enabled,
          events: updated.events,
          name: updated.name,
        },
        organizationId,
        resourceId: updated.id,
        resourceType: "notification",
      });
      return updated;
    },
  )
  .delete(
    "/channels/:channelId",
    {
      orgPermission: { notification: ["manage"] },
      params: channelParams,
    },
    async ({ organizationId, params, request, set, userId }) => {
      const deleted = await deleteNotificationChannel(db.client, {
        channelId: params.channelId,
        organizationId,
      });
      if (!deleted) {
        throw new NotFoundError("Notification channel not found");
      }
      await recordAudit(request, {
        action: "notification.delete",
        actorUserId: userId,
        organizationId,
        resourceId: params.channelId,
        resourceType: "notification",
      });
      set.status = 204;
    },
  )
  .post(
    "/channels/:channelId/test",
    {
      orgPermission: { notification: ["manage"] },
      params: channelParams,
    },
    async ({ organizationId, params, request, set, userId }) => {
      const delivery = await enqueueTestNotification(db.client, {
        channelId: params.channelId,
        organizationId,
      });
      if (!delivery) {
        throw new NotFoundError("Notification channel not found");
      }
      await publishNotificationWakeup(redis);
      await recordAudit(request, {
        action: "notification.test",
        actorUserId: userId,
        metadata: { deliveryId: delivery.id },
        organizationId,
        resourceId: params.channelId,
        resourceType: "notification",
      });
      set.status = 202;
      return { deliveryId: delivery.id };
    },
  )
  .get(
    "/channels/:channelId/deliveries",
    {
      orgPermission: { notification: ["read"] },
      params: channelParams,
    },
    ({ organizationId, params }) =>
      listChannelDeliveries(db.client, {
        channelId: params.channelId,
        organizationId,
      }),
  );

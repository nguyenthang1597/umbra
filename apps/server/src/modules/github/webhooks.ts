import { db } from "@deps/db";
import { requireGitHub } from "@deps/github";
import { redis } from "@deps/redis";
import { handleInstallationEvent, handleRepositoryEvent } from "@libs/ci";
import {
  toInstallationEvent,
  toRepositoryEvent,
  verifySignature,
} from "@libs/github";
import {
  publishJobWakeup,
  publishNotificationWakeup,
  publishReportWakeup,
} from "@libs/storage";
import Elysia from "elysia";
import { createHash } from "node:crypto";

import { BadRequestError, UnauthorizedError } from "../../libs/errors";

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequestError("The webhook content type must be JSON");
  }
};

export const webhookRoutes = new Elysia({
  name: "webhooks",
  prefix: "/webhooks",
}).post(
  "/github",
  // The signature covers the exact bytes, so parse only after checking it.
  { parse: "text" },
  async ({ body, request: { headers } }) => {
    const { client, config } = requireGitHub();
    const raw = typeof body === "string" ? body : "";
    const signature = headers.get("x-hub-signature-256");
    if (!verifySignature(raw, signature, config.webhookSecret)) {
      throw new UnauthorizedError("Invalid signature");
    }
    const deliveryId = headers.get("x-github-delivery");
    if (!deliveryId) {
      throw new BadRequestError("Missing delivery id");
    }

    const eventName = headers.get("x-github-event");
    const payload = parseJson(raw);
    const delivery = {
      bodyHash: createHash("sha256").update(raw).digest("hex"),
      deliveryId,
    };

    const installationEvent = toInstallationEvent(eventName, payload);
    if (installationEvent) {
      const result = await handleInstallationEvent(
        db.client,
        delivery,
        installationEvent,
      );
      return { pipelineIds: [], status: result.status };
    }

    const event = toRepositoryEvent(eventName, payload);
    if (!event) {
      return { pipelineIds: [], status: "ignored" };
    }
    const result = await handleRepositoryEvent(
      db.client,
      client,
      delivery,
      event,
    );
    const wakeups: Promise<boolean>[] = result.queuedOrganizations.map(
      (orgId) => publishJobWakeup(redis, orgId),
    );
    if (result.pipelineIds.length > 0) {
      wakeups.push(publishReportWakeup(redis), publishNotificationWakeup(redis));
    }
    await Promise.all(wakeups);
    return { pipelineIds: result.pipelineIds, status: result.status };
  },
);

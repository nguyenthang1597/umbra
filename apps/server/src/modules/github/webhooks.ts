import { db } from "@deps/db";
import { requireGitHub } from "@deps/github";
import { handleRepositoryEvent } from "@libs/ci";
import { toRepositoryEvent, verifySignature } from "@libs/github";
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

    const event = toRepositoryEvent(
      headers.get("x-github-event"),
      parseJson(raw),
    );
    if (!event) {
      return { pipelineIds: [], status: "ignored" };
    }
    return handleRepositoryEvent(
      db.client,
      client,
      { bodyHash: createHash("sha256").update(raw).digest("hex"), deliveryId },
      event,
    );
  },
);

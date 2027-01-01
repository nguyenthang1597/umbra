import {
  notificationChannels,
  notificationDeliveries,
  pipelines,
  projects,
} from "@libs/database/schema";
import { and, desc, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";

import type { Database, Transaction } from "./transitions";

import { decryptSecret, encryptSecret, type Keyring } from "./secrets";

export const NOTIFICATION_EVENTS = [
  "pipeline.failed",
  "pipeline.recovered",
  "pipeline.succeeded",
  "pipeline.canceled",
] as const;

export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];
export type NotificationChannelKind = "webhook" | "slack" | "discord";

const MAX_DELIVERY_ATTEMPTS = 6;
const DISPATCH_BATCH_SIZE = 25;
const REQUEST_TIMEOUT_MS = 10_000;
const SECONDS_PER_DAY = 86_400;

const parseIpv4Octets = (ip: string): [number, number, number, number] | null => {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
};

const isBlockedIpv4 = (ip: string): boolean => {
  const octets = parseIpv4Octets(ip);
  if (!octets) {
    return true;
  }
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  return a >= 224;
};

/** Returns true if an IPv4 or IPv6 address points to loopback, link-local, or private space. */
export const isBlockedIp = (rawIp: string): boolean => {
  const ip = rawIp.trim().toLowerCase().replaceAll(/^\[|\]$/g, "");
  const version = isIP(ip);
  if (version === 4) {
    return isBlockedIpv4(ip);
  }
  if (version === 6) {
    if (ip === "::" || ip === "::1") {
      return true;
    }
    if (ip.startsWith("::ffff:")) {
      return isBlockedIpv4(ip.slice("::ffff:".length));
    }
    if (
      ip.startsWith("fc") ||
      ip.startsWith("fd") ||
      ip.startsWith("fe8") ||
      ip.startsWith("fe9") ||
      ip.startsWith("fea") ||
      ip.startsWith("feb") ||
      ip.startsWith("ff")
    ) {
      return true;
    }
    return false;
  }
  return true;
};

const isBlockedHostname = (hostname: string): boolean => {
  const lower = hostname.toLowerCase().replace(/\.$/, "");
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }
  const stripped = lower.replaceAll(/^\[|\]$/g, "");
  if (isIP(stripped) !== 0) {
    return isBlockedIp(stripped);
  }
  return false;
};

/** Static URL syntax and SSRF check (without DNS lookup). */
export const validateWebhookUrlSyntax = (
  rawUrl: string,
  options?: { allowPrivate?: boolean },
): { ok: true; url: URL } | { ok: false; error: string } => {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { error: "Invalid webhook URL", ok: false };
  }
  const allowPrivate = Boolean(options?.allowPrivate);
  if (parsed.protocol !== "https:" && !(allowPrivate && parsed.protocol === "http:")) {
    return { error: "Webhook URL must use https://", ok: false };
  }
  if (parsed.username || parsed.password) {
    return { error: "Webhook URL must not include embedded credentials", ok: false };
  }
  if (!allowPrivate && isBlockedHostname(parsed.hostname)) {
    return {
      error: "Webhook URL host cannot target localhost or private networks",
      ok: false,
    };
  }
  return { ok: true, url: parsed };
};

export interface PinnedAddress {
  address: string;
  family: 4 | 6;
}

export type WebhookLookupFn = (
  hostname: string,
) => Promise<{ address: string; family: number }[]>;

export type ValidateWebhookUrlResult =
  | { ok: true; pinnedAddress: PinnedAddress | null; url: URL }
  | { ok: false; error: string };

const defaultWebhookLookup: WebhookLookupFn = (hostname) =>
  lookup(hostname, { all: true });

/**
 * Full SSRF validation including DNS resolution. Returns a validated pinned IP
 * address so outbound delivery can dial that exact IP without a second DNS
 * lookup (closing the DNS-rebinding TOCTOU window).
 */
export const validateWebhookUrl = async (
  rawUrl: string,
  options?: { allowPrivate?: boolean; lookupImpl?: WebhookLookupFn },
): Promise<ValidateWebhookUrlResult> => {
  const checked = validateWebhookUrlSyntax(rawUrl, options);
  if (!checked.ok) {
    return checked;
  }
  const host = checked.url.hostname.replaceAll(/^\[|\]$/g, "");
  const ipVersion = isIP(host);
  if (ipVersion !== 0) {
    return {
      ok: true,
      pinnedAddress: { address: host, family: ipVersion === 6 ? 6 : 4 },
      url: checked.url,
    };
  }
  const resolveDns = options?.lookupImpl ?? defaultWebhookLookup;
  try {
    const records = await resolveDns(host);
    if (records.length === 0) {
      return { error: "Webhook URL host did not resolve", ok: false };
    }
    if (
      !options?.allowPrivate &&
      records.some((record) => isBlockedIp(record.address))
    ) {
      return {
        error: "Webhook URL resolved to a blocked private or link-local IP",
        ok: false,
      };
    }
    const primary = records[0]!;
    const family =
      primary.family === 6 || isIP(primary.address) === 6 ? 6 : 4;
    return {
      ok: true,
      pinnedAddress: { address: primary.address, family },
      url: checked.url,
    };
  } catch {
    if (options?.allowPrivate && !options?.lookupImpl) {
      return { ok: true, pinnedAddress: null, url: checked.url };
    }
    return { error: "Could not resolve webhook URL host", ok: false };
  }
};

/** Computes the `X-Umbra-Signature-256` HMAC signature header value. */
export const signWebhookPayload = (secret: string, rawBody: string): string =>
  `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;

export interface NotificationPayload {
  commitSha?: string;
  error?: string | null;
  pipelineId?: string;
  projectId?: string;
  projectName?: string;
  ref?: string;
  status?: string;
  triggerType?: string;
  message?: string;
}

const EVENT_TITLES: Record<string, string> = {
  "channel.test": "Umbra test notification",
  "pipeline.canceled": "Pipeline canceled",
  "pipeline.failed": "Pipeline failed",
  "pipeline.recovered": "Pipeline recovered",
  "pipeline.succeeded": "Pipeline succeeded",
};

const DISCORD_COLORS: Record<string, number> = {
  "channel.test": 0x63_66_F1,
  "pipeline.canceled": 0x71_71_7A,
  "pipeline.failed": 0xEF_44_44,
  "pipeline.recovered": 0x10_B9_81,
  "pipeline.succeeded": 0x22_C5_5E,
};

const shortRef = (ref?: string) =>
  ref ? ref.replace(/^refs\/(heads|tags)\//, "") : "";

/** Formats a notification delivery body for webhook, Slack, or Discord. */
export const formatNotificationBody = (
  kind: NotificationChannelKind,
  event: string,
  deliveryId: string,
  payload: NotificationPayload,
  detailsBaseUrl?: string,
): Record<string, unknown> => {
  const detailsUrl =
    detailsBaseUrl && payload.pipelineId
      ? `${detailsBaseUrl.replace(/\/+$/, "")}/pipelines/${payload.pipelineId}`
      : undefined;
  const title = EVENT_TITLES[event] ?? event;
  const refLabel = shortRef(payload.ref);
  const shaLabel = payload.commitSha ? payload.commitSha.slice(0, 8) : "";

  if (kind === "slack") {
    const summary = payload.projectName
      ? `${title}: *${payload.projectName}* (${refLabel} @ \`${shaLabel}\`)`
      : payload.message ?? title;
    const blocks: Record<string, unknown>[] = [
      {
        text: { text: summary, type: "mrkdwn" },
        type: "section",
      },
    ];
    if (payload.error) {
      blocks.push({
        text: { text: `\`\`\`${payload.error.slice(0, 500)}\`\`\``, type: "mrkdwn" },
        type: "section",
      });
    }
    if (detailsUrl) {
      blocks.push({
        elements: [{ text: `<${detailsUrl}|View pipeline in Umbra>`, type: "mrkdwn" }],
        type: "context",
      });
    }
    return { blocks, text: summary };
  }

  if (kind === "discord") {
    const fields: { inline: boolean; name: string; value: string }[] = [];
    if (payload.projectName) {
      fields.push({ inline: true, name: "Project", value: payload.projectName });
    }
    if (refLabel) {
      fields.push({ inline: true, name: "Ref", value: `\`${refLabel}\`` });
    }
    if (shaLabel) {
      fields.push({ inline: true, name: "Commit", value: `\`${shaLabel}\`` });
    }
    return {
      embeds: [
        {
          color: DISCORD_COLORS[event] ?? 0x63_66_F1,
          description: payload.error ?? payload.message ?? undefined,
          fields,
          timestamp: new Date().toISOString(),
          title,
          ...(detailsUrl ? { url: detailsUrl } : {}),
        },
      ],
    };
  }

  return {
    deliveryId,
    detailsUrl,
    event,
    pipeline: payload.pipelineId
      ? {
          commitSha: payload.commitSha,
          error: payload.error ?? null,
          id: payload.pipelineId,
          projectId: payload.projectId,
          projectName: payload.projectName,
          ref: payload.ref,
          status: payload.status,
          triggerType: payload.triggerType,
        }
      : undefined,
    message: payload.message,
    timestamp: new Date().toISOString(),
  };
};

/**
 * Enqueues durable notification deliveries inside the caller's transaction when
 * a pipeline enters a terminal state (FAILED, SUCCEEDED, CANCELED).
 */
export const enqueuePipelineNotifications = async (
  tx: Transaction,
  input: {
    pipelineId: string;
    status: "FAILED" | "SUCCEEDED" | "CANCELED";
  },
): Promise<number> => {
  const [row] = await tx
    .select({
      commitSha: pipelines.commitSha,
      error: pipelines.error,
      organizationId: pipelines.organizationId,
      projectId: pipelines.projectId,
      projectName: projects.name,
      ref: pipelines.ref,
      triggerType: pipelines.triggerType,
    })
    .from(pipelines)
    .innerJoin(projects, eq(projects.id, pipelines.projectId))
    .where(eq(pipelines.id, input.pipelineId));
  if (!row) {
    return 0;
  }

  const candidates = await tx
    .select({
      events: notificationChannels.events,
      id: notificationChannels.id,
    })
    .from(notificationChannels)
    .where(
      and(
        eq(notificationChannels.organizationId, row.organizationId),
        eq(notificationChannels.enabled, true),
        or(
          isNull(notificationChannels.projectId),
          eq(notificationChannels.projectId, row.projectId),
        ),
      ),
    );
  if (candidates.length === 0) {
    return 0;
  }

  let recovered = false;
  if (input.status === "SUCCEEDED") {
    const [previous] = await tx
      .select({ status: pipelines.status })
      .from(pipelines)
      .where(
        and(
          eq(pipelines.organizationId, row.organizationId),
          eq(pipelines.projectId, row.projectId),
          eq(pipelines.ref, row.ref),
          ne(pipelines.id, input.pipelineId),
          inArray(pipelines.status, ["SUCCEEDED", "FAILED", "CANCELED"]),
        ),
      )
      .orderBy(desc(pipelines.createdAt))
      .limit(1);
    recovered = previous?.status === "FAILED";
  }

  const payload: NotificationPayload = {
    commitSha: row.commitSha,
    error: row.error,
    pipelineId: input.pipelineId,
    projectId: row.projectId,
    projectName: row.projectName,
    ref: row.ref,
    status: input.status,
    triggerType: row.triggerType,
  };

  const toInsert: (typeof notificationDeliveries.$inferInsert)[] = [];
  for (const channel of candidates) {
    const subscribed = new Set(channel.events);
    let chosenEvent: NotificationEvent | null = null;
    if (input.status === "FAILED" && subscribed.has("pipeline.failed")) {
      chosenEvent = "pipeline.failed";
    } else if (
      input.status === "CANCELED" &&
      subscribed.has("pipeline.canceled")
    ) {
      chosenEvent = "pipeline.canceled";
    } else if (input.status === "SUCCEEDED") {
      if (recovered && subscribed.has("pipeline.recovered")) {
        chosenEvent = "pipeline.recovered";
      } else if (subscribed.has("pipeline.succeeded")) {
        chosenEvent = "pipeline.succeeded";
      }
    }
    if (chosenEvent) {
      toInsert.push({
        channelId: channel.id,
        event: chosenEvent,
        organizationId: row.organizationId,
        payload: payload as Record<string, unknown>,
        pipelineId: input.pipelineId,
      });
    }
  }

  if (toInsert.length > 0) {
    await tx.insert(notificationDeliveries).values(toInsert);
  }
  return toInsert.length;
};

const channelSecretScope = (organizationId: string, channelId: string) => ({
  key: `notification_channel:${channelId}`,
  organizationId,
  projectId: channelId,
});

const serializeChannel = (row: typeof notificationChannels.$inferSelect) => ({
  createdAt: row.createdAt,
  enabled: row.enabled,
  events: row.events,
  hasSecret: Boolean(row.secretCiphertext),
  id: row.id,
  kind: row.kind,
  name: row.name,
  projectId: row.projectId,
  updatedAt: row.updatedAt,
  url: row.url,
});

export const listNotificationChannels = async (
  db: Database,
  organizationId: string,
) => {
  const rows = await db
    .select()
    .from(notificationChannels)
    .where(eq(notificationChannels.organizationId, organizationId))
    .orderBy(desc(notificationChannels.createdAt));
  return rows.map((row) => serializeChannel(row));
};

export const createNotificationChannel = async (
  db: Database,
  input: {
    enabled?: boolean;
    events: NotificationEvent[];
    kind: NotificationChannelKind;
    name: string;
    organizationId: string;
    projectId?: string | null;
    secret?: string;
    url: string;
  },
  keyring: Keyring,
) => {
  const id = Bun.randomUUIDv7();
  const encrypted = input.secret
    ? encryptSecret(
        input.secret,
        channelSecretScope(input.organizationId, id),
        keyring,
      )
    : null;
  const [created] = await db
    .insert(notificationChannels)
    .values({
      enabled: input.enabled ?? true,
      events: [...new Set(input.events)],
      id,
      kind: input.kind,
      name: input.name,
      organizationId: input.organizationId,
      projectId: input.projectId ?? null,
      ...(encrypted
        ? {
            secretAuthTag: encrypted.authTag,
            secretCiphertext: encrypted.ciphertext,
            secretIv: encrypted.iv,
            secretKekVersion: encrypted.kekVersion,
            secretWrappedDek: encrypted.wrappedDek,
          }
        : {}),
      url: input.url,
    })
    .returning();
  return serializeChannel(created!);
};

export const updateNotificationChannel = async (
  db: Database,
  input: {
    channelId: string;
    enabled?: boolean;
    events?: NotificationEvent[];
    name?: string;
    organizationId: string;
    secret?: string | null;
    url?: string;
  },
  keyring: Keyring,
) => {
  const patch: Partial<typeof notificationChannels.$inferInsert> = {
    updatedAt: new Date(),
  };
  if (input.name !== undefined) {
    patch.name = input.name;
  }
  if (input.url !== undefined) {
    patch.url = input.url;
  }
  if (input.enabled !== undefined) {
    patch.enabled = input.enabled;
  }
  if (input.events !== undefined) {
    patch.events = [...new Set(input.events)];
  }
  if (input.secret === null) {
    patch.secretAuthTag = null;
    patch.secretCiphertext = null;
    patch.secretIv = null;
    patch.secretKekVersion = null;
    patch.secretWrappedDek = null;
  } else if (input.secret) {
    const encrypted = encryptSecret(
      input.secret,
      channelSecretScope(input.organizationId, input.channelId),
      keyring,
    );
    patch.secretAuthTag = encrypted.authTag;
    patch.secretCiphertext = encrypted.ciphertext;
    patch.secretIv = encrypted.iv;
    patch.secretKekVersion = encrypted.kekVersion;
    patch.secretWrappedDek = encrypted.wrappedDek;
  }

  const [updated] = await db
    .update(notificationChannels)
    .set(patch)
    .where(
      and(
        eq(notificationChannels.id, input.channelId),
        eq(notificationChannels.organizationId, input.organizationId),
      ),
    )
    .returning();
  return updated ? serializeChannel(updated) : null;
};

export const deleteNotificationChannel = async (
  db: Database,
  input: { channelId: string; organizationId: string },
): Promise<boolean> => {
  const deleted = await db
    .delete(notificationChannels)
    .where(
      and(
        eq(notificationChannels.id, input.channelId),
        eq(notificationChannels.organizationId, input.organizationId),
      ),
    )
    .returning({ id: notificationChannels.id });
  return deleted.length > 0;
};

export const enqueueTestNotification = async (
  db: Database,
  input: { channelId: string; organizationId: string },
) => {
  const [channel] = await db
    .select({ id: notificationChannels.id, name: notificationChannels.name })
    .from(notificationChannels)
    .where(
      and(
        eq(notificationChannels.id, input.channelId),
        eq(notificationChannels.organizationId, input.organizationId),
      ),
    );
  if (!channel) {
    return null;
  }
  const [delivery] = await db
    .insert(notificationDeliveries)
    .values({
      channelId: channel.id,
      event: "channel.test",
      organizationId: input.organizationId,
      payload: {
        message: `Test notification from Umbra for channel "${channel.name}".`,
      },
    })
    .returning({ id: notificationDeliveries.id });
  return delivery!;
};

export const listChannelDeliveries = (
  db: Database,
  input: { channelId: string; limit?: number; organizationId: string },
) =>
  db
    .select({
      attempts: notificationDeliveries.attempts,
      createdAt: notificationDeliveries.createdAt,
      deliveredAt: notificationDeliveries.deliveredAt,
      event: notificationDeliveries.event,
      id: notificationDeliveries.id,
      lastError: notificationDeliveries.lastError,
      lastStatusCode: notificationDeliveries.lastStatusCode,
      pipelineId: notificationDeliveries.pipelineId,
      status: notificationDeliveries.status,
    })
    .from(notificationDeliveries)
    .where(
      and(
        eq(notificationDeliveries.channelId, input.channelId),
        eq(notificationDeliveries.organizationId, input.organizationId),
      ),
    )
    .orderBy(desc(notificationDeliveries.createdAt))
    .limit(Math.min(Math.max(input.limit ?? 25, 1), 100));

const claimDueDelivery = async (db: Database) => {
  const next = db
    .select({ id: notificationDeliveries.id })
    .from(notificationDeliveries)
    .where(
      and(
        eq(notificationDeliveries.status, "PENDING"),
        lte(notificationDeliveries.nextAttemptAt, sql`now()`),
      ),
    )
    .orderBy(notificationDeliveries.nextAttemptAt)
    .limit(1)
    .for("update", { skipLocked: true });

  const [claimed] = await db
    .update(notificationDeliveries)
    .set({
      nextAttemptAt: sql`now() + interval '60 seconds'`,
    })
    .where(inArray(notificationDeliveries.id, next))
    .returning();
  return claimed;
};

const decryptChannelSecret = (
  channel: typeof notificationChannels.$inferSelect,
  keyring?: Keyring,
): string | null => {
  if (
    !keyring ||
    !channel.secretCiphertext ||
    !channel.secretIv ||
    !channel.secretAuthTag ||
    !channel.secretWrappedDek ||
    channel.secretKekVersion === null
  ) {
    return null;
  }
  return decryptSecret(
    {
      authTag: channel.secretAuthTag,
      ciphertext: channel.secretCiphertext,
      iv: channel.secretIv,
      kekVersion: channel.secretKekVersion,
      wrappedDek: channel.secretWrappedDek,
    },
    channelSecretScope(channel.organizationId, channel.id),
    keyring,
  );
};

const buildPinnedHeaders = (
  headers: Record<string, string>,
  url: URL,
  byteLength: number,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "host" || lower === "content-length") {
      continue;
    }
    out[lower] = value;
  }
  out.host = url.host;
  out["content-length"] = String(byteLength);
  return out;
};

const sendPinnedWebhookPost = (input: {
  body: string;
  headers: Record<string, string>;
  pinnedAddress: PinnedAddress;
  timeoutMs: number;
  tlsCa?: string | Buffer;
  url: URL;
}): Promise<{ statusCode: number }> =>
  new Promise((resolve, reject) => {
    const isHttps = input.url.protocol === "https:";
    const originalHost = input.url.hostname.replaceAll(/^\[|\]$/g, "");
    const defaultPort = isHttps ? 443 : 80;
    const port = input.url.port ? Number(input.url.port) : defaultPort;
    const bodyBuf = Buffer.from(input.body, "utf8");
    const requestHeaders = buildPinnedHeaders(
      input.headers,
      input.url,
      bodyBuf.byteLength,
    );
    const pinnedLookup = (
      _hostname: string,
      opts: unknown,
      callback: (
        err: NodeJS.ErrnoException | null,
        address: string | { address: string; family: number }[],
        family?: number,
      ) => void,
    ) => {
      const wantsAll =
        typeof opts === "object" &&
        opts !== null &&
        Boolean((opts as { all?: boolean }).all);
      if (wantsAll) {
        callback(null, [
          {
            address: input.pinnedAddress.address,
            family: input.pinnedAddress.family,
          },
        ]);
        return;
      }
      callback(null, input.pinnedAddress.address, input.pinnedAddress.family);
    };

    const baseOptions = {
      agent: false as const,
      family: input.pinnedAddress.family,
      headers: requestHeaders,
      host: input.pinnedAddress.address,
      lookup: pinnedLookup,
      method: "POST",
      path: `${input.url.pathname}${input.url.search}`,
      port,
      timeout: input.timeoutMs,
    };

    const onResponse = (res: {
      resume: () => void;
      statusCode?: number;
    }) => {
      res.resume();
      resolve({ statusCode: res.statusCode ?? 0 });
    };

    const req = isHttps
      ? httpsRequest(
          {
            ...baseOptions,
            ...(input.tlsCa ? { ca: input.tlsCa } : {}),
            ...(isIP(originalHost) === 0
              ? {
                  checkServerIdentity: (_host, cert) =>
                    checkServerIdentity(originalHost, cert),
                  servername: originalHost,
                }
              : {}),
            rejectUnauthorized: true,
          },
          onResponse,
        )
      : httpRequest(baseOptions, onResponse);

    req.on("timeout", () => {
      req.destroy(new Error("Webhook request timed out"));
    });
    req.on("error", reject);
    req.end(bodyBuf);
  });

/**
 * Sends a single outbound webhook POST after SSRF URL/DNS validation.
 * Pins the validated IP directly on the TCP/TLS socket (preserving TLS SNI and
 * hostname certificate verification) to eliminate DNS-rebinding TOCTOU windows,
 * and never follows HTTP 3xx redirects.
 */
export const postWebhookSafely = async (input: {
  allowPrivate?: boolean;
  body: string;
  fetchImpl?: typeof fetch;
  headers: Record<string, string>;
  lookupImpl?: WebhookLookupFn;
  timeoutMs?: number;
  tlsCa?: string | Buffer;
  url: string;
}): Promise<{ ok: true; statusCode: number } | { ok: false; statusCode: number | null; error: string }> => {
  const checked = await validateWebhookUrl(input.url, {
    allowPrivate: input.allowPrivate,
    lookupImpl: input.lookupImpl,
  });
  if (!checked.ok) {
    return { error: checked.error, ok: false, statusCode: null };
  }

  const timeoutMs = input.timeoutMs ?? REQUEST_TIMEOUT_MS;
  let statusCode: number;
  if (input.fetchImpl || !checked.pinnedAddress) {
    const sendFetch = input.fetchImpl ?? fetch;
    const response = await sendFetch(checked.url.toString(), {
      body: input.body,
      headers: input.headers,
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    statusCode = response.status;
  } else {
    ({ statusCode } = await sendPinnedWebhookPost({
      body: input.body,
      headers: input.headers,
      pinnedAddress: checked.pinnedAddress,
      timeoutMs,
      tlsCa: input.tlsCa,
      url: checked.url,
    }));
  }

  if (statusCode >= 300 && statusCode < 400) {
    return {
      error: `Webhook endpoint returned HTTP ${statusCode} redirect, which is blocked to prevent SSRF`,
      ok: false,
      statusCode,
    };
  }
  if (statusCode < 200 || statusCode >= 300) {
    return {
      error: `Endpoint returned HTTP ${statusCode}`,
      ok: false,
      statusCode,
    };
  }
  return { ok: true, statusCode };
};

/**
 * Claims and delivers pending outbound notifications with SSRF checks, HMAC
 * signing, and exponential backoff retries.
 */
export const dispatchPendingNotifications = async (
  db: Database,
  options?: {
    allowPrivate?: boolean;
    detailsBaseUrl?: string;
    fetchImpl?: typeof fetch;
    keyring?: Keyring;
  },
): Promise<{ delivered: number; failed: number; errors: unknown[] }> => {
  let delivered = 0;
  let failed = 0;
  const errors: unknown[] = [];

  for (let i = 0; i < DISPATCH_BATCH_SIZE; i += 1) {
    const delivery = await claimDueDelivery(db);
    if (!delivery) {
      break;
    }

    const [channel] = await db
      .select()
      .from(notificationChannels)
      .where(eq(notificationChannels.id, delivery.channelId));
    if (!channel) {
      await db
        .update(notificationDeliveries)
        .set({ lastError: "Channel deleted", status: "FAILED" })
        .where(eq(notificationDeliveries.id, delivery.id));
      failed += 1;
      continue;
    }

    const attemptNumber = delivery.attempts + 1;
    let statusCode: number | null = null;
    try {
      const bodyObject = formatNotificationBody(
        channel.kind,
        delivery.event,
        delivery.id,
        delivery.payload as NotificationPayload,
        options?.detailsBaseUrl,
      );
      const rawBody = JSON.stringify(bodyObject);
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "user-agent": "umbra-ci",
        "x-umbra-delivery": delivery.id,
        "x-umbra-event": delivery.event,
      };
      const signingSecret = decryptChannelSecret(channel, options?.keyring);
      if (signingSecret) {
        headers["x-umbra-signature-256"] = signWebhookPayload(
          signingSecret,
          rawBody,
        );
      }

      const result = await postWebhookSafely({
        allowPrivate: options?.allowPrivate,
        body: rawBody,
        fetchImpl: options?.fetchImpl,
        headers,
        url: channel.url,
      });
      ({ statusCode } = result);
      if (!result.ok) {
        throw new Error(result.error);
      }

      await db
        .update(notificationDeliveries)
        .set({
          attempts: attemptNumber,
          deliveredAt: sql`now()`,
          lastError: null,
          lastStatusCode: statusCode,
          status: "DELIVERED",
        })
        .where(eq(notificationDeliveries.id, delivery.id));
      delivered += 1;
    } catch (error) {
      errors.push(error);
      const exhausted = attemptNumber >= MAX_DELIVERY_ATTEMPTS;
      const backoffSeconds = 10 * 2 ** (attemptNumber - 1);
      await db
        .update(notificationDeliveries)
        .set({
          attempts: attemptNumber,
          lastError:
            error instanceof Error ? error.message.slice(0, 500) : String(error),
          lastStatusCode: statusCode,
          nextAttemptAt: sql`now() + make_interval(secs => ${backoffSeconds})`,
          status: exhausted ? "FAILED" : "PENDING",
        })
        .where(eq(notificationDeliveries.id, delivery.id));
      if (exhausted) {
        failed += 1;
      }
    }
  }

  return { delivered, errors, failed };
};

/** Prunes completed/failed notification deliveries older than `olderThanDays`. */
export const pruneExpiredNotificationDeliveries = async (
  db: Database,
  olderThanDays: number,
  batchSize = 500,
): Promise<number> => {
  const seconds = olderThanDays * SECONDS_PER_DAY;
  const rows = await db.execute<{ id: string }>(sql`
    WITH expired AS (
      SELECT ${notificationDeliveries.id}
      FROM ${notificationDeliveries}
      WHERE ${notificationDeliveries.status} <> 'PENDING'
        AND ${notificationDeliveries.createdAt} < now() - make_interval(secs => ${seconds})
      LIMIT ${batchSize}
    )
    DELETE FROM ${notificationDeliveries} d
    USING expired e
    WHERE d.id = e.id
    RETURNING d.id
  `);
  return rows.length;
};

import { createDb, schema } from "@libs/database";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";

import type { Database } from "./transitions";

import {
  listAuditLogs,
  pruneExpiredAuditLogs,
  recordAuditEvent,
} from "./audit";
import { claimJob } from "./claim";
import { finishJob } from "./leases";
import {
  createNotificationChannel,
  deleteNotificationChannel,
  dispatchPendingNotifications,
  enqueueTestNotification,
  listChannelDeliveries,
  listNotificationChannels,
  pruneExpiredNotificationDeliveries,
  signWebhookPayload,
  updateNotificationChannel,
} from "./notifications";
import { cancelPipeline, createPipeline } from "./pipelines";
import { parseKeyring } from "./secrets";

const pgUrl = process.env.TEST_DATABASE_URL;
const keyring = parseKeyring(`1:${Buffer.alloc(32, 9).toString("base64")}`);

const singleJobSource = JSON.stringify({
  jobs: {
    build: { steps: [{ image: "alpine", name: "s", run: "true" }] },
  },
  version: 1,
});

describe.skipIf(!pgUrl)(
  "audit logs & outbound notifications against real PostgreSQL",
  () => {
    let database: ReturnType<typeof createDb>;
    let db: Database;
    const organizations: string[] = [];
    const users: string[] = [];
    const runners: string[] = [];

    beforeAll(async () => {
      database = createDb(pgUrl!, {}, { max: 15 });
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
      if (users.length > 0) {
        await db.delete(schema.user).where(inArray(schema.user.id, users));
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
        .values({
          name: "noti-repo",
          organizationId: id,
          repoUrl: "https://x.test/noti-repo",
        })
        .returning();
      return { organizationId: id, projectId: project!.id };
    };

    const createRunner = async (organizationId: string) => {
      const [row] = await db
        .insert(schema.runners)
        .values({
          isolationTier: "dind-sysbox",
          name: "noti-runner",
          organizationId,
          provider: "vps",
          scope: "organization",
          tokenHash: Bun.randomUUIDv7(),
        })
        .returning();
      runners.push(row!.id);
      return row!.id;
    };

    test("records scrubbed audit events, supports tenant-scoped filtered listing, and prunes expired logs", async () => {
      const owner = await createTenant();
      const otherOrg = await createTenant();
      const actorId = Bun.randomUUIDv7();
      users.push(actorId);
      await db.insert(schema.user).values({
        createdAt: new Date(),
        email: `actor-${actorId}@umbra.test`,
        emailVerified: true,
        id: actorId,
        name: "Alice Admin",
        updatedAt: new Date(),
      });

      await recordAuditEvent(db, {
        action: "secret.set",
        actorUserId: actorId,
        ipAddress: "203.0.113.10",
        metadata: {
          authorization: "Bearer should-strip",
          key: "DEPLOY_KEY",
          password: "nope",
          secret: "raw-secret",
          token: "tok",
          value: "raw-value",
        },
        organizationId: owner.organizationId,
        resourceId: "DEPLOY_KEY",
        resourceType: "secret",
      });
      await recordAuditEvent(db, {
        action: "secret_rot.run",
        actorUserId: actorId,
        metadata: { key: "API_KEY" },
        organizationId: owner.organizationId,
        resourceId: "API_KEY",
        resourceType: "secret",
      });
      await recordAuditEvent(db, {
        action: "project.created",
        actorUserId: actorId,
        metadata: { name: "noti-repo" },
        organizationId: owner.organizationId,
        resourceId: owner.projectId,
        resourceType: "project",
      });
      await recordAuditEvent(db, {
        action: "secret.set",
        metadata: { key: "OTHER_ORG_KEY" },
        organizationId: otherOrg.organizationId,
        resourceId: "OTHER_ORG_KEY",
        resourceType: "secret",
      });

      // Backdate one record to test cursor pagination and retention pruning.
      const allOwner = await listAuditLogs(db, {
        organizationId: owner.organizationId,
      });
      expect(allOwner).toHaveLength(3);
      const secretSetRow = allOwner.find((r) => r.action === "secret.set")!;
      expect(secretSetRow.actorName).toBe("Alice Admin");
      expect(secretSetRow.actorEmail).toBe(`actor-${actorId}@umbra.test`);
      expect(secretSetRow.metadata).toEqual({ key: "DEPLOY_KEY" });

      // Action prefix filter with escaped `_` must match only `secret_rot.run`.
      const escapedFilter = await listAuditLogs(db, {
        action: "secret_",
        organizationId: owner.organizationId,
        resourceType: "secret",
      });
      expect(escapedFilter.map((r) => r.action)).toEqual(["secret_rot.run"]);

      // Resource type filter and tenant isolation.
      const projectsOnly = await listAuditLogs(db, {
        organizationId: owner.organizationId,
        resourceType: "project",
      });
      expect(projectsOnly.map((r) => r.action)).toEqual(["project.created"]);

      const otherOrgLogs = await listAuditLogs(db, {
        organizationId: otherOrg.organizationId,
      });
      expect(otherOrgLogs).toHaveLength(1);
      expect(otherOrgLogs[0]?.resourceId).toBe("OTHER_ORG_KEY");

      // Backdate secret.set to 120 days ago, test `before` cursor and `pruneExpiredAuditLogs`.
      await db
        .update(schema.auditLogs)
        .set({ createdAt: sql`now() - interval '120 days'` })
        .where(eq(schema.auditLogs.id, secretSetRow.id));

      const beforeCutoff = await listAuditLogs(db, {
        before: new Date(Date.now() - 60 * 86_400 * 1000),
        organizationId: owner.organizationId,
      });
      expect(beforeCutoff.map((r) => r.id)).toEqual([secretSetRow.id]);

      const pruned = await pruneExpiredAuditLogs(db, 90, 100);
      expect(pruned).toBeGreaterThanOrEqual(1);

      const afterPrune = await listAuditLogs(db, {
        organizationId: owner.organizationId,
      });
      expect(afterPrune.map((r) => r.action).toSorted()).toEqual([
        "project.created",
        "secret_rot.run",
      ]);
    });

    test("manages channels and enqueues failed, recovered, succeeded, and canceled pipeline notifications", async () => {
      const owner = await createTenant();
      const otherOrg = await createTenant();
      const [otherProject] = await db
        .insert(schema.projects)
        .values({
          name: "other-proj",
          organizationId: owner.organizationId,
          repoUrl: "https://x.test/other-proj",
        })
        .returning();
      const runnerId = await createRunner(owner.organizationId);

      // Channel CRUD + secret encryption/clear + cross-org guard.
      const orgChannel = await createNotificationChannel(
        db,
        {
          events: ["pipeline.failed", "pipeline.recovered"],
          kind: "webhook",
          name: "Org Alerts",
          organizationId: owner.organizationId,
          secret: "initial-secret",
          url: "http://127.0.0.1:4100/org",
        },
        keyring,
      );
      expect(orgChannel.hasSecret).toBe(true);

      const projectChannel = await createNotificationChannel(
        db,
        {
          events: ["pipeline.succeeded", "pipeline.canceled"],
          kind: "slack",
          name: "Project Feed",
          organizationId: owner.organizationId,
          projectId: owner.projectId,
          url: "http://127.0.0.1:4100/proj",
        },
        keyring,
      );
      expect(projectChannel.hasSecret).toBe(false);

      const disabledChannel = await createNotificationChannel(
        db,
        {
          enabled: false,
          events: [
            "pipeline.failed",
            "pipeline.recovered",
            "pipeline.succeeded",
            "pipeline.canceled",
          ],
          kind: "discord",
          name: "Disabled",
          organizationId: owner.organizationId,
          url: "http://127.0.0.1:4100/disabled",
        },
        keyring,
      );

      const otherProjectChannel = await createNotificationChannel(
        db,
        {
          events: ["pipeline.failed", "pipeline.succeeded"],
          kind: "webhook",
          name: "Other Project",
          organizationId: owner.organizationId,
          projectId: otherProject!.id,
          url: "http://127.0.0.1:4100/other-proj",
        },
        keyring,
      );

      const tempChannel = await createNotificationChannel(
        db,
        {
          events: ["pipeline.failed"],
          kind: "webhook",
          name: "Temp",
          organizationId: owner.organizationId,
          secret: "temp-secret",
          url: "http://127.0.0.1:4100/temp",
        },
        keyring,
      );
      expect(
        await updateNotificationChannel(
          db,
          {
            channelId: tempChannel.id,
            organizationId: otherOrg.organizationId,
            secret: null,
          },
          keyring,
        ),
      ).toBeNull();
      const cleared = await updateNotificationChannel(
        db,
        {
          channelId: tempChannel.id,
          name: "Temp Renamed",
          organizationId: owner.organizationId,
          secret: null,
        },
        keyring,
      );
      expect(cleared?.hasSecret).toBe(false);
      expect(cleared?.name).toBe("Temp Renamed");
      expect(
        await deleteNotificationChannel(db, {
          channelId: tempChannel.id,
          organizationId: otherOrg.organizationId,
        }),
      ).toBe(false);
      expect(
        await deleteNotificationChannel(db, {
          channelId: tempChannel.id,
          organizationId: owner.organizationId,
        }),
      ).toBe(true);

      const listed = await listNotificationChannels(db, owner.organizationId);
      expect(listed).toHaveLength(4);

      // 1. Invalid pipeline YAML enqueues `pipeline.failed` immediately.
      const invalid = await createPipeline(db, {
        ...owner,
        commitSha: "0".repeat(40),
        ref: "refs/heads/invalid-branch",
        source: "version: 99",
        triggerType: "push",
        trust: "trusted",
      });
      expect(invalid.error).toBeString();

      // 2. Failed pipeline on `refs/heads/main`.
      const failedRun = await createPipeline(db, {
        ...owner,
        commitSha: "1".repeat(40),
        ref: "refs/heads/main",
        source: singleJobSource,
        triggerType: "push",
        trust: "trusted",
      });
      const claim1 = (await claimJob(db, runnerId))!;
      await finishJob(
        db,
        { attempt: claim1.job.attempt, jobId: claim1.job.id, runnerId },
        { exitCode: 1, outcome: "FAILED" },
      );

      // 3. Next pipeline on `refs/heads/main` succeeds -> triggers `pipeline.recovered` on orgChannel
      //    and `pipeline.succeeded` on projectChannel (not subscribed to recovered).
      const recoveredRun = await createPipeline(db, {
        ...owner,
        commitSha: "2".repeat(40),
        ref: "refs/heads/main",
        source: singleJobSource,
        triggerType: "push",
        trust: "trusted",
      });
      const claim2 = (await claimJob(db, runnerId))!;
      await finishJob(
        db,
        { attempt: claim2.job.attempt, jobId: claim2.job.id, runnerId },
        { exitCode: 0, outcome: "SUCCEEDED" },
      );

      // 4. Consecutive succeeded pipeline on `refs/heads/main` -> NOT recovered, only `pipeline.succeeded`.
      const secondSuccess = await createPipeline(db, {
        ...owner,
        commitSha: "3".repeat(40),
        ref: "refs/heads/main",
        source: singleJobSource,
        triggerType: "push",
        trust: "trusted",
      });
      const claim3 = (await claimJob(db, runnerId))!;
      await finishJob(
        db,
        { attempt: claim3.job.attempt, jobId: claim3.job.id, runnerId },
        { exitCode: 0, outcome: "SUCCEEDED" },
      );

      // 5. Canceled pipeline -> `pipeline.canceled` on projectChannel.
      const canceledRun = await createPipeline(db, {
        ...owner,
        commitSha: "4".repeat(40),
        ref: "refs/heads/main",
        source: singleJobSource,
        triggerType: "push",
        trust: "trusted",
      });
      expect(
        await cancelPipeline(db, {
          organizationId: owner.organizationId,
          pipelineId: canceledRun.pipelineId,
        }),
      ).toBe(true);

      const orgDeliveries = await listChannelDeliveries(db, {
        channelId: orgChannel.id,
        organizationId: owner.organizationId,
      });
      expect(
        orgDeliveries
          .map((d) => ({ event: d.event, pipelineId: d.pipelineId }))
          .toSorted((a, b) =>
            `${a.pipelineId}:${a.event}`.localeCompare(
              `${b.pipelineId}:${b.event}`,
            ),
          ),
      ).toEqual(
        [
          { event: "pipeline.failed", pipelineId: invalid.pipelineId },
          { event: "pipeline.failed", pipelineId: failedRun.pipelineId },
          { event: "pipeline.recovered", pipelineId: recoveredRun.pipelineId },
        ].toSorted((a, b) =>
          `${a.pipelineId}:${a.event}`.localeCompare(
            `${b.pipelineId}:${b.event}`,
          ),
        ),
      );

      const projectDeliveries = await listChannelDeliveries(db, {
        channelId: projectChannel.id,
        organizationId: owner.organizationId,
      });
      expect(
        projectDeliveries
          .map((d) => ({ event: d.event, pipelineId: d.pipelineId }))
          .toSorted((a, b) =>
            `${a.pipelineId}:${a.event}`.localeCompare(
              `${b.pipelineId}:${b.event}`,
            ),
          ),
      ).toEqual(
        [
          { event: "pipeline.succeeded", pipelineId: recoveredRun.pipelineId },
          { event: "pipeline.succeeded", pipelineId: secondSuccess.pipelineId },
          { event: "pipeline.canceled", pipelineId: canceledRun.pipelineId },
        ].toSorted((a, b) =>
          `${a.pipelineId}:${a.event}`.localeCompare(
            `${b.pipelineId}:${b.event}`,
          ),
        ),
      );

      // Disabled and other-project channels received nothing.
      expect(
        await listChannelDeliveries(db, {
          channelId: disabledChannel.id,
          organizationId: owner.organizationId,
        }),
      ).toEqual([]);
      expect(
        await listChannelDeliveries(db, {
          channelId: otherProjectChannel.id,
          organizationId: owner.organizationId,
        }),
      ).toEqual([]);

      // Clean up this org's pending deliveries so subsequent dispatch tests start clean.
      await db
        .delete(schema.organization)
        .where(eq(schema.organization.id, owner.organizationId));
    });

    test("dispatches signed webhooks, blocks 3xx redirects with backoff until terminal FAILED, and prunes expired deliveries", async () => {
      const owner = await createTenant();
      const otherOrg = await createTenant();

      const okChannel = await createNotificationChannel(
        db,
        {
          events: ["pipeline.failed"],
          kind: "webhook",
          name: "Signed Receiver",
          organizationId: owner.organizationId,
          secret: "whsec_integration_test",
          url: "http://127.0.0.1:4100/ok",
        },
        keyring,
      );

      const flakyChannel = await createNotificationChannel(
        db,
        {
          events: ["pipeline.failed"],
          kind: "webhook",
          name: "Redirecting Receiver",
          organizationId: owner.organizationId,
          url: "http://127.0.0.1:4100/redirect",
        },
        keyring,
      );

      expect(
        await enqueueTestNotification(db, {
          channelId: okChannel.id,
          organizationId: otherOrg.organizationId,
        }),
      ).toBeNull();

      const okDelivery = (await enqueueTestNotification(db, {
        channelId: okChannel.id,
        organizationId: owner.organizationId,
      }))!;
      const flakyDelivery = (await enqueueTestNotification(db, {
        channelId: flakyChannel.id,
        organizationId: owner.organizationId,
      }))!;

      const receivedRequests: {
        body: string;
        headers: Record<string, string>;
        redirect?: RequestRedirect;
        url: string;
      }[] = [];

      const mockFetch = ((input: string | URL | Request, init?: RequestInit) => {
        const targetUrl = typeof input === "string" ? input : input.toString();
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = typeof init?.body === "string" ? init.body : "";
        receivedRequests.push({
          body,
          headers,
          redirect: init?.redirect,
          url: targetUrl,
        });
        if (targetUrl.endsWith("/ok")) {
          return Promise.resolve(new Response("accepted", { status: 202 }));
        }
        return Promise.resolve(
          new Response(null, {
            headers: { location: "http://169.254.169.254/latest/meta-data/" },
            status: 302,
          }),
        );
      }) as typeof fetch;

      // Pass 1: okDelivery succeeds with verified HMAC signature; flakyDelivery is blocked on 302 and stays PENDING.
      const pass1 = await dispatchPendingNotifications(db, {
        allowPrivate: true,
        detailsBaseUrl: "https://ci.umbra.test",
        fetchImpl: mockFetch,
        keyring,
      });
      expect(pass1.delivered).toBe(1);
      expect(pass1.failed).toBe(0);
      expect(pass1.errors).toHaveLength(1);

      const okReq = receivedRequests.find((r) => r.url.endsWith("/ok"))!;
      expect(okReq.redirect).toBe("manual");
      expect(okReq.headers["x-umbra-event"]).toBe("channel.test");
      expect(okReq.headers["x-umbra-delivery"]).toBe(okDelivery.id);
      expect(okReq.headers["x-umbra-signature-256"]).toBe(
        signWebhookPayload("whsec_integration_test", okReq.body),
      );

      const okHistory = await listChannelDeliveries(db, {
        channelId: okChannel.id,
        organizationId: owner.organizationId,
      });
      expect(okHistory[0]).toMatchObject({
        attempts: 1,
        event: "channel.test",
        id: okDelivery.id,
        lastError: null,
        lastStatusCode: 202,
        status: "DELIVERED",
      });
      expect(okHistory[0]?.deliveredAt).not.toBeNull();

      // Cross-org history isolation.
      expect(
        await listChannelDeliveries(db, {
          channelId: okChannel.id,
          organizationId: otherOrg.organizationId,
        }),
      ).toEqual([]);

      // Flaky delivery recorded 302 SSRF error and backed off into PENDING.
      const [flakyAfter1] = await db
        .select()
        .from(schema.notificationDeliveries)
        .where(eq(schema.notificationDeliveries.id, flakyDelivery.id));
      expect(flakyAfter1?.status).toBe("PENDING");
      expect(flakyAfter1?.attempts).toBe(1);
      expect(flakyAfter1?.lastStatusCode).toBe(302);
      expect(flakyAfter1?.lastError).toContain("redirect");

      // Drive attempts 2..6 to exhaust retries and verify terminal FAILED transition.
      for (let attempt = 2; attempt <= 6; attempt += 1) {
        await db
          .update(schema.notificationDeliveries)
          .set({ nextAttemptAt: sql`now() - interval '1 second'` })
          .where(eq(schema.notificationDeliveries.id, flakyDelivery.id));
        const res = await dispatchPendingNotifications(db, {
          allowPrivate: true,
          fetchImpl: mockFetch,
          keyring,
        });
        expect(res.failed).toBe(attempt === 6 ? 1 : 0);
      }

      const [flakyExhausted] = await db
        .select()
        .from(schema.notificationDeliveries)
        .where(eq(schema.notificationDeliveries.id, flakyDelivery.id));
      expect(flakyExhausted?.status).toBe("FAILED");
      expect(flakyExhausted?.attempts).toBe(6);

      // Retention pruning: removes old DELIVERED/FAILED deliveries while keeping old PENDING and fresh DELIVERED.
      const [oldPending] = await db
        .insert(schema.notificationDeliveries)
        .values({
          channelId: okChannel.id,
          createdAt: sql`now() - interval '45 days'`,
          event: "channel.test",
          nextAttemptAt: sql`now() + interval '1 day'`,
          organizationId: owner.organizationId,
          payload: { message: "still pending" },
          status: "PENDING",
        })
        .returning({ id: schema.notificationDeliveries.id });

      const [freshDelivered] = await db
        .insert(schema.notificationDeliveries)
        .values({
          attempts: 1,
          channelId: okChannel.id,
          createdAt: sql`now() - interval '1 day'`,
          deliveredAt: sql`now() - interval '1 day'`,
          event: "channel.test",
          organizationId: owner.organizationId,
          payload: { message: "fresh" },
          status: "DELIVERED",
        })
        .returning({ id: schema.notificationDeliveries.id });

      await db
        .update(schema.notificationDeliveries)
        .set({ createdAt: sql`now() - interval '45 days'` })
        .where(
          inArray(schema.notificationDeliveries.id, [
            okDelivery.id,
            flakyDelivery.id,
          ]),
        );

      const prunedCount = await pruneExpiredNotificationDeliveries(db, 30, 100);
      expect(prunedCount).toBeGreaterThanOrEqual(2);

      const remaining = await db
        .select({ id: schema.notificationDeliveries.id })
        .from(schema.notificationDeliveries)
        .where(eq(schema.notificationDeliveries.organizationId, owner.organizationId));
      expect(remaining.map((r) => r.id).toSorted()).toEqual(
        [freshDelivered!.id, oldPending!.id].toSorted(),
      );
    });
  },
);

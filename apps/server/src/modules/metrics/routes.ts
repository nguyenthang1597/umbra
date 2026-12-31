import { db } from "@deps/db";
import { collectDatabaseMetrics } from "@libs/ci";
import { createUmbraMetrics, PROMETHEUS_CONTENT_TYPE } from "@libs/metrics";
import Elysia from "elysia";

const metrics = createUmbraMetrics();

export const metricsRoutes = new Elysia({ name: "metrics" }).get(
  "/metrics",
  async ({ request, set }) => {
    const token = process.env.METRICS_TOKEN?.trim();
    if (token) {
      const header = request.headers.get("authorization");
      if (header !== `Bearer ${token}`) {
        set.status = 401;
        return "Unauthorized";
      }
    }

    const snapshot = await collectDatabaseMetrics(db.client);
    metrics.fleetSize.reset();
    for (const row of snapshot.fleet) {
      metrics.fleetSize.set(row.count, {
        provider: row.provider,
        state: row.status,
      });
    }
    metrics.jobsActive.reset();
    for (const row of snapshot.jobsByStatus) {
      metrics.jobsActive.set(row.count, { status: row.status });
    }
    metrics.oldestQueuedWaitSeconds.set(snapshot.oldestQueuedWaitSeconds);

    return new Response(metrics.render(), {
      headers: { "content-type": PROMETHEUS_CONTENT_TYPE },
    });
  },
);

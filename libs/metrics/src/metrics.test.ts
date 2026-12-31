import { describe, expect, test } from "bun:test";

import { createUmbraMetrics, PROMETHEUS_CONTENT_TYPE } from "./index";

describe("UmbraMetrics", () => {
  test("tracks counters, gauges, histograms, and renders Prometheus text format", () => {
    const metrics = createUmbraMetrics();

    metrics.queueWaitSeconds.observe(12.5, { trust: "trusted" });
    metrics.queueWaitSeconds.observe(0.25, { trust: "trusted" });
    metrics.claimLatencySeconds.observe(0.018);
    metrics.leaseExpiriesTotal.inc();
    metrics.leaseExpiriesTotal.inc({}, 2);
    metrics.jobTimeoutsTotal.inc({ kind: "run" });
    metrics.fleetSize.set(4, { provider: "ec2", state: "busy" });
    metrics.fleetSize.set(2, { provider: "vps", state: "online" });
    metrics.jobsActive.set(5, { status: "QUEUED" });
    metrics.retentionDeletedTotal.inc({ resource: "logs" }, 7);

    expect(metrics.leaseExpiriesTotal.get()).toBe(3);
    expect(metrics.queueWaitSeconds.snapshot({ trust: "trusted" })).toEqual({
      count: 2,
      sum: 12.75,
    });

    const text = metrics.render();
    expect(PROMETHEUS_CONTENT_TYPE).toContain("text/plain");
    expect(text).toContain("# TYPE umbra_job_queue_wait_seconds histogram");
    expect(text).toContain(
      'umbra_job_queue_wait_seconds_bucket{trust="trusted",le="0.5"} 1',
    );
    expect(text).toContain(
      'umbra_job_queue_wait_seconds_bucket{trust="trusted",le="15"} 2',
    );
    expect(text).toContain(
      'umbra_job_queue_wait_seconds_bucket{trust="trusted",le="+Inf"} 2',
    );
    expect(text).toContain('umbra_job_queue_wait_seconds_sum{trust="trusted"} 12.75');
    expect(text).toContain("umbra_job_lease_expiries_total 3");
    expect(text).toContain('umbra_fleet_size{provider="ec2",state="busy"} 4');
    expect(text).toContain('umbra_jobs_active{status="QUEUED"} 5');
    expect(text).toContain('umbra_retention_deleted_total{resource="logs"} 7');
  });
});

# Technical Debt, Known Limitations & Roadmap

This document tracks concrete technical debt observed directly in the current codebase, prioritized by operational and security impact.

---

## P1 — Security & Correctness Hardening

### 1. Outbound Webhook SSRF: Socket-Level DNS Pinning (TOCTOU)
- **Location**: `libs/ci/src/notifications.ts` (`validateWebhookUrl`, `postWebhookSafely`)
- **Current behavior**: Validates URL syntax, resolves DNS via `dns.lookup(..., { all: true })`, and blocks all HTTP 3xx redirects (`redirect: "manual"`) immediately before calling `fetch`.
- **Remaining debt**: Standard `fetch` performs a second DNS lookup internally when opening the TCP socket, leaving a narrow TOCTOU DNS-rebinding window between `lookup()` and connect.
- **Remediation**: Connect via a custom dialer/agent that pins the already-validated IP address on the socket while preserving TLS SNI.

### 2. Per-Organization / Per-User Rate Limiting Tiers
- **Location**: `apps/server/src/plugins/rate-limit.ts`
- **Current behavior**: Per-IP atomic Redis sliding-window rate limiting is active across `/v1/auth/*`, triggers/reruns/test pings, `/v1/*` writes/reads, and `POST /webhooks/github` (exempting `/healthz`, `/metrics`, and `OPTIONS`), with fail-open resilience and `X-RateLimit-*` / `Retry-After` headers.
- **Remaining debt**: Quotas are keyed by client IP only; authenticated organizations behind shared corporate NATs share one IP bucket, and custom per-organization rate tiers are not yet configurable in `organization_limits`.

### 3. Integration Test Coverage Gaps
- **Location**: `libs/ci/*.test.ts`, `apps/server/src/api.test.ts`, `apps/web/`
- **Current behavior**:
  - Live PostgreSQL integration suites in `libs/ci/src/{execution,retention,concurrency,caches,audit-notifications}.test.ts` and `libs/database/src/schema/ci.test.ts` cover DAG execution, leases, concurrency auto-cancel (including untrusted PR isolation and racing triggers), cross-job `loadUpstreamArtifacts`, `workspace_caches` exact/prefix/trust-isolated scopes and retention, `audit_logs`, and `notification_deliveries` recovery detection, HMAC dispatch, 3xx redirect blocking, and backoff retries.
  - 58 PostgreSQL/Redis/S3 integration tests skip locally unless `TEST_DATABASE_URL`, `TEST_REDIS_URL`, and `TEST_S3_*` are set; `.umbra/pipeline.yml` runs the PostgreSQL + Redis suites in self-hosted CI, while external GitHub Actions CI is not configured.
  - `apps/web` has unit tests (`ansi.test.ts`, `api.test.ts`, `dag-layout.test.ts`, `permissions.test.ts`, `status-badge.test.ts`) and production build verification, but no browser E2E suite (Playwright) covering login, org switching, live SSE logs, and RBAC visibility.

### 4. Kubernetes / Helm Packaging
- **Location**: `infra/`
- **Current behavior**: Production multi-stage Dockerfiles (`infra/docker/Dockerfile.{control-plane,web,agent}`), `infra/docker/compose.prod.yaml`, Prometheus/Grafana starter configs, and self-hosting `.umbra/pipeline.yml` are now in place, along with EC2 host hardening scripts (`infra/ec2/`).
- **Remaining debt**: No Helm chart or Terraform IaC module yet for multi-replica Kubernetes deployments with managed RDS/ElastiCache/S3.

---

## P2 — Performance & Scalability

### 5. Artifact & Cache Memory / I/O Efficiency in Go Runner *(Resolved)*
- **Location**: `agent/internal/dind/artifacts.go`, `agent/internal/dind/cache.go`
- **Resolution**:
  1. Both `downloadInputArtifacts` (`streamArtifactToTar`) and `uploadArtifacts` (`uploadArtifactFromReader`) now stream each artifact via a temporary file with bounded `io.LimitReader` / `io.CopyN` instead of `io.ReadAll`, keeping agent memory usage constant regardless of artifact size.
  2. `restoreCaches` now collects all unique `hashFiles(...)` pattern sets across all job caches/restore keys (`collectJobHashFilesPatterns`) and computes every digest in a single `/workspace/.` `CopyFromContainer` tar pass (`HashWorkspaceTar`), hashing each matched file at most once and skipping container creation entirely when no `hashFiles(...)` expression is present.

### 6. Dedicated Redis Connection per SSE Log Viewer *(Resolved)*
- **Location**: `apps/server/src/modules/jobs/routes.ts`, `apps/server/src/modules/jobs/log-multiplexer.ts`
- **Resolution**: Replaced per-viewer `new Redis()` connections with a process-wide `LogStreamMultiplexer` that shares a single lazy blocking `XREAD BLOCK` connection across all active `(jobId, attempt)` streams, performs `Last-Event-ID` catch-up and trailing checks on the shared non-blocking `redis` client, deduplicates overlap by Redis Stream ID, and automatically closes the blocking connection when idle (and skips opening one for already-completed streams).

### 7. Fixed-Interval Worker Polling for Reports & Notifications *(Resolved)*
- **Location**: `libs/storage/src/wakeup.ts`, `apps/worker/src/loop.ts`, `apps/worker/src/index.ts`, `apps/server/`, `apps/runner-gateway/`
- **Resolution**: Added Redis Pub/Sub wake-up channels (`ci:reports:wakeup` and `ci:notifications:wakeup`), coalescing `wake()` support in `startLoop`, and a shared `createWorkerWakeupSubscriber` in `apps/worker`. Pipeline mutations, job claims/completions, sweeper settlements, and notification test pings now publish immediate wake-ups while worker fallback polling slowed from 2s to 20s for retries and missed signals.

### 8. Aggregate Workspace Cache Storage Quotas *(Resolved)*
- **Location**: `libs/database/src/schema/ci.ts`, `libs/ci/src/caches.ts`, `libs/ci/src/limits.ts`, `apps/runner-gateway/src/service.ts`, `apps/server/src/modules/admin/routes.ts`, `apps/web/src/routes/admin.tsx`
- **Resolution**: Added `max_cache_bytes` (default `5 GiB`) to `organization_limits` (editable in the Platform Admin console). `createWorkspaceCacheUpload` locks the organization's limits row, enforces aggregate byte ceilings across committed + in-flight entries, evicts oldest `last_accessed_at` committed entries atomically when overflowing (never evicting in-flight uploads or mutating on quota failure), and `runner-gateway` removes evicted S3 objects.

---

## P3 — Maintainability & Code Hygiene

### 9. Hand-Maintained Frontend API Types
- **Location**: `apps/web/src/lib/api.ts` (~600 lines)
- **Current behavior**: Request/response DTO interfaces in `apps/web` are maintained manually alongside Elysia route handlers in `apps/server`.
- **Remediation**: Adopt Elysia Eden Treaty or generate TypeScript types from `/v1/openapi` to guarantee compile-time API contract parity.

### 10. Large Dashboard Route Files
- **Location**: `apps/web/src/routes/projects.$projectId.tsx` (~950 lines), `apps/web/src/components/live-log-viewer.tsx` (~850 lines), `apps/web/src/routes/notifications.tsx` (~520 lines)
- **Current behavior**: Subcomponents (`ProjectHeaderCard`, `ProjectPipelinesTab`, `ProjectSecretsTab`, `ProjectCachesTab`, `ProjectSettingsTab`, `GroupedLogsBody`, etc.) live in the same file as their parent route/viewer.
- **Remediation**: Extract into dedicated feature directories (`apps/web/src/features/projects/`, `apps/web/src/features/logs/`, `apps/web/src/features/notifications/`).

---

## Future Product Roadmap (Unbuilt Capabilities)

- **Private Container Registry Credentials**: Per-project/org image pull secrets so `steps[].image` and `services[].image` can pull from private GHCR, ECR, or Docker Hub repositories.
- **Build Matrix (`matrix:`)**: Fan out one job definition across runtime/OS combinations into parallel DAG nodes.
- **Scheduled (Cron) Pipelines**: PostgreSQL-backed per-project cron schedules dispatched by `apps/worker`.
- **Deployment Environments & Approval Gates**: Manual approval checkpoints and environment-scoped secrets before production deploy jobs.
- **Email Pipeline Alerts**: Wire Resend (`apps/worker`) as a fourth notification channel kind (`email`) alongside Slack, Discord, and webhooks.
- **Additional SCM Providers**: GitLab and Bitbucket adapters implementing the `Scm` interface in `libs/ci/src/scm.ts`.

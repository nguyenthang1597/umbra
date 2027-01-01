# Technical Debt, Known Limitations & Roadmap

This document tracks concrete technical debt observed directly in the current codebase, prioritized by operational and security impact.

---

## P1 — Security & Correctness Hardening

### 1. Outbound Webhook SSRF: Redirect & TOCTOU DNS Rebinding
- **Location**: `libs/ci/src/notifications.ts` (`validateWebhookUrl`, `dispatchPendingNotifications`)
- **Current behavior**: Validates URL syntax and resolves DNS via `dns.lookup(..., { all: true })` immediately before calling `fetch(url)`.
- **Debt**:
  1. `fetch` follows HTTP `301/302/307/308` redirects by default; an attacker-controlled public URL could redirect to `http://169.254.169.254/...` or `http://127.0.0.1:...` after passing initial validation.
  2. Standard `fetch` re-resolves DNS internally, leaving a narrow TOCTOU DNS-rebinding window between `lookup()` and TCP connect.
- **Remediation**: Pass `redirect: "error"` (or manually validate each redirect hop) immediately; long-term, connect via a custom socket/agent that pins the validated IP while preserving TLS SNI.

### 2. Missing API & Auth Rate Limiting
- **Location**: `apps/server/src/app.ts`
- **Current behavior**: No built-in rate limiting on `/v1/auth/*`, `/v1/*`, or `/webhooks/github`; relies entirely on an upstream reverse proxy / WAF.
- **Remediation**: Add Redis-backed sliding-window rate limiting middleware for auth endpoints, manual pipeline triggers, and notification test pings.

### 3. Integration Test Coverage Gaps
- **Location**: `libs/ci/*.test.ts`, `apps/server/src/api.test.ts`, `apps/web/`
- **Current behavior**:
  - 48 PostgreSQL/Redis integration tests skip unless `TEST_DATABASE_URL` and `TEST_REDIS_URL` are provided; there is no automated CI workflow running them on every commit yet.
  - Newer PostgreSQL paths—concurrency auto-cancel under racing webhooks, `workspace_caches` exact/prefix/untrusted-PR isolation, `audit_logs` queries, and `notification_deliveries` recovery detection + worker dispatch—have strong pure unit tests but no dedicated live PostgreSQL integration tests yet.
  - `apps/web` has unit tests (`ansi.test.ts`) and production build verification, but no browser E2E suite (Playwright) covering login, org switching, live SSE logs, and RBAC visibility.

### 4. Kubernetes / Helm Packaging
- **Location**: `infra/`
- **Current behavior**: Production multi-stage Dockerfiles (`infra/docker/Dockerfile.{control-plane,web,agent}`), `infra/docker/compose.prod.yaml`, Prometheus/Grafana starter configs, and self-hosting `.umbra/pipeline.yml` are now in place, along with EC2 host hardening scripts (`infra/ec2/`).
- **Remaining debt**: No Helm chart or Terraform IaC module yet for multi-replica Kubernetes deployments with managed RDS/ElastiCache/S3.

---

## P2 — Performance & Scalability

### 5. Artifact & Cache Memory / I/O Efficiency in Go Runner
- **Location**: `agent/internal/dind/artifacts.go`, `agent/internal/dind/cache.go`
- **Debt**:
  1. `downloadInputArtifacts` reads each individual upstream artifact into memory via `io.ReadAll` before writing it to the temporary tar file; very large single artifacts (hundreds of MB) spike agent RAM. Streaming each HTTP body to a temp file (or using `Content-Length` with `io.CopyN`) eliminates the memory spike.
  2. `hashWorkspaceFiles` creates a fresh helper container and streams `/workspace/.` via `CopyFromContainer` for each `hashFiles(...)` invocation. Computing all `hashFiles` globs in a single tar pass per job (or hashing inside one helper container) avoids redundant full-workspace reads on large monorepos.

### 6. Dedicated Redis Connection per SSE Log Viewer
- **Location**: `apps/server/src/modules/jobs/routes.ts`
- **Current behavior**: Each active `GET /v1/jobs/:jobId/logs/stream` SSE connection duplicates a Redis client (`redis.duplicate()`) to run blocking `XREAD BLOCK`.
- **Debt**: Works cleanly at small-to-medium scale, but hundreds of simultaneous viewers on the same job linearly consume Redis connections.
- **Remediation**: Multiplex active viewers per `(jobId, attempt)` through a single in-process broadcaster subscribed to Redis Streams or Pub/Sub.

### 7. Fixed-Interval Worker Polling for Reports & Notifications
- **Location**: `apps/worker/src/index.ts`
- **Current behavior**: `reportStatuses` and `dispatchPendingNotifications` poll PostgreSQL every 2 seconds.
- **Debt**: Adds ~1–2s average delivery latency and steady idle query load across multiple worker replicas.
- **Remediation**: Reuse the existing Redis wake-up pattern (`libs/storage/src/wakeup.ts`) to trigger immediate passes when pipelines finish or test pings are queued, falling back to a slower periodic poll (e.g. 15–30s) for retries.

### 8. Aggregate Workspace Cache Storage Quotas
- **Location**: `libs/database/src/schema/ci.ts`, `libs/ci/src/caches.ts`
- **Current behavior**: Workspace caches enforce a per-entry cap (`512 MiB` default) and time-based LRU retention (`RETENTION_CACHES_DAYS`), but no aggregate per-project or per-organization cache byte ceiling in `organization_limits`.
- **Remediation**: Add `max_cache_bytes` to `organization_limits` with LRU eviction of oldest `last_accessed_at` entries when a project approaches its budget.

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

### 11. Historical Spec Artifact in Repo Root
- **Location**: `SPEC.v1.md`
- **Current behavior**: Earlier draft `SPEC.v1.md` remains in the repository root alongside the canonical `SPEC.md` and `docs/`. Move to `docs/archive/` or remove once no longer needed for reference.

---

## Future Product Roadmap (Unbuilt Capabilities)

- **Private Container Registry Credentials**: Per-project/org image pull secrets so `steps[].image` and `services[].image` can pull from private GHCR, ECR, or Docker Hub repositories.
- **Build Matrix (`matrix:`)**: Fan out one job definition across runtime/OS combinations into parallel DAG nodes.
- **Scheduled (Cron) Pipelines**: PostgreSQL-backed per-project cron schedules dispatched by `apps/worker`.
- **Deployment Environments & Approval Gates**: Manual approval checkpoints and environment-scoped secrets before production deploy jobs.
- **Email Pipeline Alerts**: Wire Resend (`apps/worker`) as a fourth notification channel kind (`email`) alongside Slack, Discord, and webhooks.
- **Additional SCM Providers**: GitLab and Bitbucket adapters implementing the `Scm` interface in `libs/ci/src/scm.ts`.

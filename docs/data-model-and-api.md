# Data Model, RBAC & API Reference

---

## 1. PostgreSQL Schema (`libs/database/src/schema/`)

All CI tables live in [`libs/database/src/schema/ci.ts`](../libs/database/src/schema/ci.ts); Better Auth tables (`user`, `session`, `account`, `verification`, `organization`, `member`, `invitation`) live in [`libs/database/src/schema/auth.ts`](../libs/database/src/schema/auth.ts).

### Core CI Tables

| Table | Primary Key | Key Columns & Constraints | Purpose |
| :--- | :--- | :--- | :--- |
| `organization_limits` | `organization_id` | `max_concurrent_jobs` (10), `max_job_timeout_seconds` (3600), `max_artifact_bytes` (1 GiB), `max_log_bytes` (100 MiB), `allow_global_fleet` (false) | Per-org quotas and concurrency lock target during job claiming. |
| `scm_installations` | `id` (UUIDv7) | `organization_id`, `installation_id`, `account_login`, `suspended_at`; unique `(organization_id, installation_id)` | Linked GitHub App installations (one GitHub installation can be linked across multiple orgs). |
| `projects` | `id` (UUIDv7) | `organization_id`, `name`, `repo_url`, `repository_id`, `default_branch`, `scm_installation_id`; composite FK to `scm_installations` | Tracked repositories scoped to an organization. |
| `pipelines` | `id` (UUIDv7) | `organization_id`, `project_id`, `commit_sha`, `ref`, `trigger_type`, `trust`, `status`, `concurrency_group`, `check_run_id`, `reported_status`, `report_after`, `report_attempts` | Pipeline runs, GitHub check-run reporting state, and active concurrency group partial index. |
| `jobs` | `id` (UUIDv7) | `pipeline_id`, `name`, `status`, `attempt`, `max_attempts`, `required_tags[]`, `spec` (`jsonb`), `runner_id`, `lease_expires_at`, `cancel_requested_at` | Durable job queue (`jobs_claim_idx` partial index on `status = 'QUEUED'`). |
| `job_dependencies` | `(job_id, depends_on_job_id)` | Composite FKs to `jobs(organization_id, pipeline_id, id)`; `CHECK (job_id <> depends_on_job_id)` | DAG edges between jobs inside the same pipeline. |
| `job_attempts` | `(job_id, attempt)` | `runner_id`, `started_at`, `finished_at`, `exit_code`, `failure_reason`, `log_uri` | Historical execution attempts and archived S3 log pointers. |
| `artifacts` | `id` (UUIDv7) | `job_id`, `attempt`, `name`, `object_key` (unique), `size_bytes`; composite FK to `job_attempts` | Uploaded job artifact metadata (S3 objects). |
| `workspace_caches` | `id` (UUIDv7) | `project_id`, `scope`, `cache_key`, `object_key`, `size_bytes`, `committed_at`, `last_accessed_at`; unique `(project_id, scope, cache_key)` | Trust-scoped workspace dependency cache index and LRU retention metadata. |
| `secrets` | `id` (UUIDv7) | `project_id`, `key`, `ciphertext`, `iv`, `auth_tag`, `wrapped_dek`, `kek_version`; unique `(project_id, key)` | AES-256-GCM envelope-encrypted project secrets (values are never returned by any API). |
| `runners` | `id` (UUIDv7) | `scope` (`organization`/`global`), `organization_id`, `name`, `provider`, `isolation_tier`, `is_one_shot`, `labels[]`, `status`, `token_hash` (unique), `last_heartbeat_at`, `revoked_at` | Registered self-hosted and global EC2 runners. |
| `runner_registration_tokens` | `id` (UUIDv7) | `scope`, `organization_id`, `token_hash`, `expires_at`, `used_at` | Single-use registration tokens (`umbra_reg_*`). |
| `webhook_deliveries` | `delivery_id` | `body_hash` (unique), `event`, `received_at` | Inbound GitHub webhook replay protection. |
| `audit_logs` | `id` (UUIDv7) | `organization_id`, `actor_user_id`, `action`, `resource_type`, `resource_id`, `metadata`, `ip_address`, `created_at` | Append-only organization governance trail. |
| `notification_channels` | `id` (UUIDv7) | `organization_id`, `project_id` (nullable), `name`, `kind` (`webhook`/`slack`/`discord`), `url`, `events[]`, `enabled`, encrypted secret columns | Org-wide or project-scoped alert channels. |
| `notification_deliveries` | `id` (UUIDv7) | `channel_id`, `pipeline_id`, `event`, `payload`, `status` (`PENDING`/`DELIVERED`/`FAILED`), `attempts`, `next_attempt_at`, `last_status_code`, `last_error` | Durable outbox for outbound notification delivery with exponential backoff. |

### State Machines

```mermaid
stateDiagram-v2
  [*] --> PENDING
  PENDING --> QUEUED : parents succeeded
  PENDING --> SKIPPED : parent failed / canceled
  PENDING --> CANCELED : pipeline canceled
  QUEUED --> RUNNING : ClaimJob (attempt++)
  QUEUED --> CANCELED : pipeline canceled
  QUEUED --> TIMED_OUT : queue timeout
  RUNNING --> SUCCEEDED : exit 0
  RUNNING --> FAILED : step exit != 0 or retries exhausted
  RUNNING --> QUEUED : infra failure / lease expired (attempt < max)
  RUNNING --> CANCELED : cancel signal acknowledged
  RUNNING --> TIMED_OUT : run timeout
  FAILED --> QUEUED : manual rerun (new attempt)
  CANCELED --> QUEUED : manual rerun (new attempt)
  TIMED_OUT --> QUEUED : manual rerun (new attempt)
  SUCCEEDED --> QUEUED : manual rerun (new attempt)
```

---

## 2. RBAC Permission Matrix (`libs/auth/src/permissions.ts`)

| Resource / Action | `member` | `admin` | `owner` | Platform `admin` (`user.role`) |
| :--- | :---: | :---: | :---: | :---: |
| `project:read` | Yes | Yes | Yes | — |
| `project:create`, `project:update` (incl. caches delete) | No | Yes | Yes | — |
| `project:delete` | No | No | Yes | — |
| `secret:read-meta` | Yes | Yes | Yes | — |
| `secret:create`, `secret:rotate` | No | Yes | Yes | — |
| `secret:delete` | No | No | Yes | — |
| `pipeline:read`, `pipeline:trigger`, `pipeline:cancel` | Yes | Yes | Yes | — |
| `runner:read` | Yes | Yes | Yes | — |
| `runner:register`, `runner:revoke` | No | Yes | Yes | — |
| `notification:read` | Yes | Yes | Yes | — |
| `notification:manage` | No | Yes | Yes | — |
| `audit:read` | No | Yes | Yes | — |
| `/v1/admin/*` (global fleet + org limits) | No | No | No | **Yes** |

---

## 3. Control Plane HTTP API (`apps/server`)

Base URL: `http://localhost:3000`. Interactive OpenAPI documentation is served via `@elysia/openapi` at `/v1/openapi` (with Better Auth routes mounted at `/v1/auth/*`).

### Projects, Secrets & Caches
- `GET /v1/projects` — List projects in active organization.
- `POST /v1/projects` — Create project linked to a GitHub App installation repository.
- `GET /v1/projects/:projectId` — Get project details.
- `PATCH /v1/projects/:projectId` — Update project name or default branch.
- `DELETE /v1/projects/:projectId` — Delete project and cascade CI records.
- `GET /v1/projects/:projectId/secrets` — List secret metadata (keys & timestamps only).
- `POST /v1/projects/:projectId/secrets` — Create encrypted secret.
- `PUT /v1/projects/:projectId/secrets/:key` — Rotate secret value.
- `DELETE /v1/projects/:projectId/secrets/:key` — Delete secret.
- `GET /v1/projects/:projectId/caches` — List committed workspace caches.
- `DELETE /v1/projects/:projectId/caches/:cacheId` — Delete a cache entry and its S3 object.

### Pipelines, Jobs, Logs & Artifacts
- `GET /v1/projects/:projectId/pipelines` — List pipelines (filters: `status`, `triggerType`, `branch`, `limit`, `before`).
- `POST /v1/projects/:projectId/pipelines` — Manually trigger pipeline on a branch or tag ref.
- `GET /v1/pipelines/:pipelineId` — Pipeline detail with jobs and DAG dependencies.
- `POST /v1/pipelines/:pipelineId/cancel` — Cancel active pipeline and signal running jobs.
- `POST /v1/pipelines/:pipelineId/rerun` — Rerun finished pipeline (`{ failedOnly?: boolean }`).
- `POST /v1/jobs/:jobId/rerun` — Rerun finished job and reset transitive downstream jobs.
- `GET /v1/jobs/:jobId/attempts` — List attempt history with runner name, exit code, and archive status.
- `GET /v1/jobs/:jobId/logs/stream?attempt=<n>` — Live/archived SSE log stream supporting `Last-Event-ID` resume.
- `GET /v1/jobs/:jobId/artifacts` — List artifacts produced by a job.
- `GET /v1/artifacts/:artifactId/download` — Presigned short-lived S3 GET URL.

### Runners, GitHub, Notifications, Audit & Admin
- `GET /v1/runners`, `POST /v1/runners/registration-tokens`, `POST /v1/runners/:runnerId/revoke`
- `GET /v1/github/installations`, `GET /v1/github/installations/:id/repositories`, `GET /v1/github/install-url`, `GET /v1/github/callback`
- `GET /v1/notifications/channels`, `POST /v1/notifications/channels`, `PATCH /v1/notifications/channels/:id`, `DELETE /v1/notifications/channels/:id`, `POST /v1/notifications/channels/:id/test`, `GET /v1/notifications/channels/:id/deliveries`
- `GET /v1/audit-logs` — Cursor-paginated org audit logs (`action`, `resourceType`, `before`, `limit`).
- `GET /v1/admin/organizations`, `GET/PATCH /v1/admin/organizations/:orgId/limits` — Platform Admin quotas.
- `GET /v1/admin/fleet/runners`, `POST /v1/admin/fleet/registration-tokens`, `POST /v1/admin/fleet/runners/:id/revoke` — Platform Admin global fleet.
- `POST /webhooks/github` — HMAC-SHA256 verified GitHub App webhooks.
- `GET /metrics` — Prometheus metrics (optional bearer `METRICS_TOKEN`).

---

## 4. Runner Gateway Connect RPC (`libs/proto/runner.proto`)

Base URL: `http://localhost:3001`, service `umbra.runner.v1.RunnerService` (all RPCs except `RegisterRunner` require `Authorization: Bearer umbra_run_<token>`):

| RPC | Purpose |
| :--- | :--- |
| `RegisterRunner` | Exchanges a single-use `umbra_reg_*` token + host capabilities for a runner ID, permanent runner token, and derived labels. |
| `ClaimJob` | Long-polls (up to 30s, woken via Redis) for an eligible queued job and returns `JobAssignment` (steps, services, input artifacts, caches, secrets, clone token, BuildKit cache token). |
| `Heartbeat` | Renews active job lease and returns `LeaseAction` (`CONTINUE`, `CANCEL`, `ABORT`). |
| `AppendLog` | Streams masked log chunks to Redis Streams (enforcing `max_log_bytes`) and piggybacks `LeaseAction`. |
| `CreateArtifactUpload` | Enforces `max_artifact_bytes`, records `artifacts` row, returns presigned S3 PUT URL. |
| `ResolveCache` | Looks up exact key + `restore_keys` across trust-isolated scopes, updates `last_accessed_at`, returns presigned S3 GET URL. |
| `CreateCacheUpload` | Reserves cache slot in the job's isolated write scope (or returns `skip_already_exists`), returns presigned S3 PUT URL. |
| `CommitCacheUpload` | Marks uploaded cache tarball as committed and visible to future jobs. |
| `ReportJobResult` | Reports terminal outcome (`SUCCEEDED`, `FAILED`, `CANCELED`, `INFRASTRUCTURE_FAILURE`), advances DAG, triggers immediate log archival. |
| `ReportOffline` | Best-effort graceful shutdown RPC marking persistent runners `OFFLINE` immediately. |

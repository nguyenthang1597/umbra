# System Implementation Blueprint: Multi-Tenant Distributed CI Platform

You are implementing a production-grade, multi-tenant CI platform supporting heterogeneous runners (local developer machines, persistent VPS/on-prem servers, and ephemeral AWS EC2 Spot/On-Demand fleets) with Docker-in-Docker (DinD) job isolation.

Follow every architectural invariant and phased milestone below. Do not take shortcuts that weaken tenant isolation, lease safety, or container sandboxing.

---

## 1. Tech Stack & Repository Layout

Use a **Bun workspaces monorepo** for the TypeScript Control Plane and a **Go module** for the lightweight Runner Agent.

```text
/
├── apps/
│   ├── server/                 # Elysia HTTP API, Better Auth, Webhooks, SSE log streaming
│   ├── runner-gateway/      # Outbound gRPC (HTTP/2) + HTTPS long-poll fallback bridge to RabbitMQ
│   ├── worker-orchestrator/ # Outbox Relay, Postgres Lease Sweeper, DAG advancement worker
│   └── worker-ec2-scaler/   # Polls RabbitMQ queue depth & manages AWS EC2 warm pool / Spot launches
├── packages/
│   ├── db/                  # Drizzle ORM PostgreSQL schema, migrations, typed DB client
│   ├── auth/                # Better Auth config, RBAC permissions, Elysia guard macros
│   ├── queue/               # RabbitMQ topology setup (Topic exchange, DLX, typed publishers)
│   └── proto/               # Shared Protobuf definitions (runner_gateway.proto) & generated stubs
├── agent/                   # Go static binary (Runner Agent)
│   ├── cmd/ci-agent/
│   └── internal/            # docker (moby/client), dind, transport (gRPC/HTTP), masker, imds, janitor
└── infra/
    └── docker
        └── compose.dev.yml   # Local dev: Postgres, RabbitMQ, Redis, seaweedfs
```

### Required Versions & Packages

- **Runtime & HTTP:** Bun + `elysia`, `@elysiajs/cors`, `@elysiajs/openapi`.
- **Auth:** `better-auth` + `@better-auth/drizzle-adapter` with `admin`, `organization`, and `openAPI` plugins.
  - Enable `transaction: true` in `drizzleAdapter` and `advanced: { database: { joins: true } }`.
  - Run `bunx auth@latest generate` to generate Drizzle schema + relations, then apply via `drizzle-kit`.
- **Data & Messaging:** `drizzle-orm` + PostgreSQL, `amqplib` (RabbitMQ), Redis (`ioredis` or Bun native Redis) for live log Pub/Sub, S3-compatible client (AWS S3 / MinIO) for artifacts, BuildKit cache, and archived logs.
- **Runner Agent (Go):** Go 1.24+, `google.golang.org/grpc`, `github.com/moby/moby/client` and `github.com/moby/moby/api` (do NOT import deprecated `github.com/docker/docker`), plus an Aho-Corasick streaming secret masker.

---

## 2. Non-Negotiable Architecture Invariants

1. **PostgreSQL Is the Single Source of Truth; RabbitMQ Is a Dispatch Signal Only:**
   - Never hold an unacknowledged RabbitMQ delivery while a build executes.
   - Always write `jobs` state transitions (`QUEUED`) and `outbox_events` in the **same PostgreSQL transaction**.
   - Outbox Relay publishes to RabbitMQ using `SELECT ... FOR UPDATE SKIP LOCKED`.
   - When a runner claims a job, atomically execute:
     ```sql
     UPDATE jobs
     SET status = 'RUNNING', runner_id = $1, lease_expires_at = NOW() + INTERVAL '30 seconds', attempt = attempt + 1
     WHERE id = $2 AND status = 'QUEUED'
     RETURNING *;
     ```
     ACK the RabbitMQ message **immediately** after this transaction commits.
   - Runners extend `lease_expires_at` every 10s via heartbeat. The Lease Sweeper marks expired `RUNNING` jobs failed and requeues if `attempt < max_attempts`.

2. **Never Expose RabbitMQ to the Public Internet:**
   - Local machines and EC2 runners connect **outbound-only on port 443** to `apps/runner-gateway` via gRPC (with HTTPS long-poll fallback).
   - `runner-gateway` bridges `RabbitMQ <-> Runner Agents` and enforces per-runner token authentication and org-scoped queue bindings.

3. **Three Strictly Separated Auth Planes:**
   - **Human UI / CLI (`/api/*`, `/api/auth/*`):** Better Auth sessions + `admin` & `organization` RBAC macros.
   - **Runner Gateway (`/runner/*` & gRPC):** Scoped runner tokens (SHA-256 hashed in `runners`, bound to `organization_id` or `scope = 'global'`). Never route runners through Better Auth cookies.
   - **Git Webhooks (`/webhooks/*`):** HMAC-SHA256 signature verification against per-project webhook secrets.

4. **Strict Multi-Tenancy:**
   - Every CI table (`projects`, `pipelines`, `jobs`, `secrets`, `runners`) must carry `organization_id TEXT REFERENCES organization(id)` (nullable on `runners` ONLY when `scope = 'global'`).
   - Always resolve `organizationId` from the authenticated Better Auth session (`session.activeOrganizationId`)—never trust an `organizationId` from request bodies.
   - Topic exchange `ci.jobs` routing key format:
     - Org-private runners: `org.<organization_id>.<provider>.<os>.<arch>.<isolation_tier>`
     - Global ephemeral EC2 fleet: `global.ec2.<os>.<arch>.dind-vm`
   - Prefix all S3 artifact and BuildKit cache keys with `<organization_id>/<project_id>/`.

5. **Docker-in-Docker (DinD) Security Boundaries:**
   - **NEVER** mount host `/var/run/docker.sock` into any build step container.
   - Enforce isolation mode per host type:
     - Ephemeral 1-shot EC2 VM: `--privileged` DinD allowed (VM hypervisor is the boundary; terminate instance after 1 job).
     - Persistent VPS / Linux Local: `--runtime=sysbox-runc` or `docker:dind-rootless` required.
     - Reject privileged DinD on persistent/shared hosts.
   - Each job gets isolated resources labeled `ci.managed=true`, `ci.job_id=<id>`, `ci.runner_id=<id>`:
     - Bridge network `job-{id}-net`
     - Volumes: `job-{id}-work`, `job-{id}-certs`, `job-{id}-docker-data` (mounted at `/var/lib/docker` inside DinD; never share `/var/lib/docker` across jobs).
   - Step containers connect to DinD strictly via mutual TLS (`DOCKER_HOST=tcp://dind-{id}:2376`, `DOCKER_TLS_VERIFY=1`, `DOCKER_CERT_PATH=/certs/client`).
   - Always enforce `--cpus`, `--memory`, and `--pids-limit` on both DinD and step containers, and pass `--mtu=1450` + `--registry-mirror` to `dockerd`.
   - On EC2 Launch Templates, enforce **IMDSv2 with `HttpPutResponseHopLimit=1`** and `DOCKER-USER` iptables rules blocking `169.254.169.254/32` and private Control Plane VPC CIDRs from container subnets.

6. **Decoupled Logs, Artifacts, and Secrets:**
   - Never insert build log lines into PostgreSQL.
   - Runners mask secrets in memory (raw, Base64, URL-encoded) via Aho-Corasick before shipping 16–32 KB chunks.
   - API fans out live chunks via Redis Pub/Sub to SSE endpoints and flushes immutable logs to S3/MinIO, persisting only `log_uri` in Postgres.
   - Artifacts and BuildKit remote caches upload/download directly between Runner and S3 via short-lived presigned URLs.

---

## 3. Data Model & RBAC Specification

### Better Auth Custom CI Permissions (`packages/auth/src/permissions.ts`)

Extend `defaultStatements` from `better-auth/plugins/organization/access` without dropping default `organization`, `member`, or `invitation` statements:

- `project`: `["create", "read", "update", "delete"]`
- `pipeline`: `["trigger", "cancel", "read"]`
- `runner`: `["register", "revoke", "read"]`
- `secret`: `["create", "read-meta", "rotate", "delete"]`

Map roles:

- `owner`: full permissions on all resources.
- `admin`: all except `project:delete` and `secret:delete`.
- `member`: `project:read`, `pipeline:trigger|cancel|read`, `runner:read`, `secret:read-meta`.
- Platform `admin` (via Better Auth `admin` plugin): global fleet management (`/api/admin/fleet/*`), user management, global EC2 config.

### Core CI Tables (`packages/db/src/schema/ci.ts`)

Implement with proper foreign keys and composite tenant indexes (`(organization_id, created_at)`, `(status, lease_expires_at)`):

- `projects` (`id`, `organization_id`, `name`, `repo_url`, `webhook_secret_enc`, `created_at`)
- `pipelines` (`id`, `organization_id`, `project_id`, `commit_sha`, `ref`, `trigger_type`, `triggered_by_user_id`, `status`, `created_at`)
- `jobs` (`id`, `organization_id`, `pipeline_id`, `name`, `status` [`PENDING|QUEUED|RUNNING|SUCCEEDED|FAILED|CANCELED|TIMED_OUT`], `required_tags` JSONB, `steps` JSONB, `runner_id`, `lease_expires_at`, `attempt`, `max_attempts`, `log_uri`, `created_at`, `finished_at`)
- `job_dependencies` (`job_id`, `depends_on_job_id`, composite PK)
- `runners` (`id`, `organization_id` nullable, `scope` [`organization|global`], `name`, `provider` [`local|ec2|vps`], `isolation_tier` [`dind-vm|dind-sysbox|dind-rootless`], `labels` JSONB, `status` [`ONLINE|OFFLINE|DRAINING`], `auth_token_hash`, `last_heartbeat_at`)
- `runner_registration_tokens` (`id`, `organization_id` nullable, `scope`, `token_hash`, `expires_at`, `used_at`)
- `secrets` (`id`, `organization_id`, `project_id`, `key`, `ciphertext`, `iv`, `created_by`, `updated_at`, unique `(project_id, key)`)
- `outbox_events` (`id`, `aggregate_id`, `routing_key`, `payload` JSONB, `created_at`, `published_at`)

---

## 4. Phased Execution Plan

Complete and verify each phase sequentially before moving to the next.

### Phase 1: Foundation, Local Infra & Database Schema

- Initialize Bun workspaces, strict `tsconfig.json`, and `infra/docker-compose.yml` (Postgres 16, RabbitMQ 3.13+ with management plugin, Redis 7, MinIO, local Docker Registry pull-through mirror).
- Configure `packages/auth` (Better Auth + Drizzle adapter + `admin` & `organization` plugins + custom CI permissions).
- Define all CI tables in `packages/db`, generate Better Auth schema & Drizzle migrations, and run migrations cleanly against local Postgres.
- **Verification:** `bun run db:migrate` succeeds cleanly; unit tests verify org RBAC permission matrix and tenant foreign keys.

### Phase 2: Control Plane API (`apps/api`) & Orchestrator Workers (`apps/worker-orchestrator`)

- Build Elysia `authPlugin` with `.mount(auth.handler)` and typed macros: `auth`, `platformAdmin`, and `requireOrgPermission(permissions)`.
- Implement REST endpoints:
  - Projects CRUD & encrypted secrets management (AES-256-GCM envelope encryption).
  - Pipeline trigger (manual + GitHub HMAC webhook) parsing a YAML DAG into `pipelines`, `jobs`, `job_dependencies`, and `outbox_events` in one transaction.
  - Pipeline cancellation (cancels pending jobs and signals active runners via Redis/Gateway).
  - One-time runner registration token issuance.
  - Live log streaming (`GET /api/jobs/:id/logs/stream` via SSE backed by Redis Pub/Sub, falling back to S3 presigned/streamed archive once finished).
- Implement `packages/queue` (Topic exchange `ci.jobs`, DLX `ci.jobs.dlx` with queue TTL for `TIMED_OUT` transitions).
- Implement `apps/worker-orchestrator`:
  - Outbox Relay loop (`FOR UPDATE SKIP LOCKED` -> RabbitMQ publish -> mark `published_at`).
  - Lease Sweeper loop (detects `RUNNING` jobs past `lease_expires_at` -> fail/requeue).
  - DAG Advancement service (on job `SUCCEEDED`, atomically unlocks `PENDING` children whose parents all succeeded and inserts their `outbox_events`).
- **Verification:** Triggering a 3-node diamond DAG (`build -> [test-a, test-b] -> deploy`) queues only `build`, publishes to RabbitMQ via Outbox, and unlocks downstream jobs only after upstream completion.

### Phase 3: Runner Gateway (`apps/runner-gateway`) & Protobuf Contract

- Define `packages/proto/runner_gateway.proto` with RPCs:
  - `RegisterRunner(RegisterRequest) -> RegisterResponse` (exchanges 1-time registration token for persistent/ephemeral runner token).
  - `ClaimJob(ClaimRequest) -> ClaimResponse` (consumes from matching RabbitMQ queue, runs atomic Postgres lease claim, ACKs RabbitMQ, returns job steps, JIT decrypted secrets, and S3 presigned URLs).
  - `Heartbeat(stream HeartbeatPing) -> stream ControlSignal` (bi-directional stream: 10s lease renewals from agent, instant `CANCEL` / `DRAIN` / `SELF_UPDATE` commands from gateway).
  - `StreamLogs(stream LogChunk) -> LogAck` (publishes to Redis Pub/Sub and buffers flush to S3/MinIO).
  - `ReportJobResult(JobResultRequest) -> JobResultResponse` (marks final status and triggers DAG advancement).
- Implement an HTTP/1.1 JSON long-poll fallback adapter sharing the exact same claim/heartbeat/log services for restrictive corporate proxies.
- **Verification:** Integration test simulating a mock runner registering, claiming a job, streaming logs visible on the SSE endpoint, renewing leases, and handling mid-job cancellation.

### Phase 4: Go Lightweight Runner Agent (`agent/`)

- Build statically compiled Go CLI (`ci-agent`) supporting `config.toml` + env var overrides + `--once` ephemeral flag.
- Implement host auto-discovery: OS/arch/CPU/RAM/disk, Docker `/info` inspection for `sysbox-runc` vs rootless, and AWS EC2 IMDSv2 metadata probe.
- Implement the DinD Execution Engine using `github.com/moby/moby/client`:
  1. Provision `job-{id}-net`, `job-{id}-work`, `job-{id}-certs`, `job-{id}-docker-data` with `ci.managed=true` labels.
  2. Boot `docker:27-dind` with configured runtime, resource caps, `--mtu=1450`, and registry mirror; wait for TLS port `2376` readiness.
  3. Run isolated git-clone init container into `job-{id}-work`.
  4. Execute steps sequentially with `DOCKER_HOST=tcp://dind-{id}:2376`, `DOCKER_TLS_VERIFY=1`, `DOCKER_CERT_PATH=/certs/client`, and BuildKit remote cache flags pointing to presigned S3/registry config.
  5. Stream stdout/stderr through an in-memory Aho-Corasick secret masker into a bounded ring buffer.
  6. Always teardown containers, networks, and volumes in a `defer` cleanup block regardless of success, failure, panic, or `CANCEL`.
- Implement background routines:
  - Startup & periodic **Orphan Janitor** reaping stale `ci.managed=true` Docker resources.
  - **EC2 Spot IMDSv2 Watcher** polling rebalance recommendation (enter drain mode) and 2-minute spot termination notice (flush logs + release job immediately).
  - Graceful `SIGINT`/`SIGTERM` shutdown and Ed25519-verified atomic self-updater for persistent hosts.
- **Verification:** End-to-end test running `ci-agent` locally against `docker-compose.yml`: execute a real job that runs `docker build` inside DinD, confirm secrets appear as `[MASKED]` in live SSE logs, confirm zero orphaned Docker containers/volumes remain after completion or mid-run cancellation.

### Phase 5: AWS EC2 Fleet Scaler (`apps/worker-ec2-scaler`) & Infra Hardening

- Implement `apps/worker-ec2-scaler` using `@aws-sdk/client-ec2`:
  - Poll RabbitMQ Management API for `global.ec2.*` queue depth vs. idle online EC2 runners.
  - Launch instances from a pre-baked AMI Launch Template (Spot with automatic On-Demand fallback on `InsufficientInstanceCapacity`) passing a single-use global registration token via User Data (`ci-agent --once`).
  - Terminate idle warm-pool instances past configurable cooldown.
- Add `infra/ec2/` scripts configuring:
  - EC2 Launch Template with `HttpTokens=required` and `HttpPutResponseHopLimit=1`.
  - `DOCKER-USER` iptables/nftables rules blocking `169.254.169.254/32` and private Control Plane CIDRs.
  - XFS `pquota` formatting for NVMe instance-store `/var/lib/docker`.
  - `systemd` unit files (Linux/EC2) and `launchd` plist (macOS).
- **Verification:** Unit tests mocking AWS EC2 SDK verifying Spot-to-On-Demand fallback, single-use token generation, scale-to-zero idle termination, and User Data rendering.

---

## 5. Working Rules for the AI Agent

- Do not skip tests or hardcode secrets; load all secrets from environment variables with schema validation at startup.
- Keep domain logic (DAG scheduling, lease claiming, encryption, DinD lifecycle) pure and unit-testable outside HTTP/gRPC transport handlers.
- After completing each phase, run typechecking (`bun run typecheck`), Go tests (`go test ./...`), and report verified outputs plus any open blockers before starting the next phase.

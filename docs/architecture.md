# System Architecture

Umbra is a multi-tenant, distributed CI/CD platform built around a **PostgreSQL-first job queue**, **outbound-only Go runner agents**, **Docker-in-Docker (DinD) isolation**, and **three strictly separated authentication planes**.

---

## 1. High-Level Topology

```mermaid
flowchart LR
  subgraph Users["Users & External Systems"]
    Browser["Web Browser"]
    GitHub["GitHub App & Webhooks"]
    NotiTarget["Slack / Discord / Webhooks"]
  end

  subgraph ControlPlane["Control Plane (Bun / TypeScript)"]
    Web["apps/web\nTanStack Start + React\n:5173"]
    Server["apps/server\nElysia HTTP API + SSE\n:3000"]
    Gateway["apps/runner-gateway\nConnect RPC\n:3001"]
    Worker["apps/worker\nSweeper, Archiver, Reporters"]
    Scaler["apps/ec2-scaler\nEC2 Spot/On-Demand Autoscaler"]
  end

  subgraph DataPlane["State & Storage"]
    PG[("PostgreSQL 18\nSource of Truth & Job Queue\n:5432")]
    Redis[("Redis 8\nLive Logs, Wakeups, BullMQ\n:6379")]
    S3[("SeaweedFS / S3\nArchived Logs, Artifacts, Caches\n:8333")]
    Registry[("OCI Registry + Mirror\nBuildKit Cache\n:5000 / :5001")]
  end

  subgraph Runners["Compute Fleet (Outbound-Only)"]
    Agent["agent/ (Go ci-agent)\nDinD Sandbox + Services + Cache"]
  end

  Browser --> Web
  Browser -- "HTTP + SSE" --> Server
  GitHub -- "Signed Webhooks" --> Server
  Server --> PG
  Server --> Redis
  Server -- "Presigned URLs" --> S3

  Agent -- "Connect RPC (Outbound Only)" --> Gateway
  Agent -- "Presigned PUT/GET" --> S3
  Agent -- "Scoped RS256 JWT" --> Registry
  Gateway --> PG
  Gateway --> Redis
  Gateway --> S3

  Worker --> PG
  Worker --> Redis
  Worker --> S3
  Worker -- "Check Runs" --> GitHub
  Worker -- "Signed HTTP POST" --> NotiTarget
  Scaler --> PG
```

---

## 2. Non-Negotiable Architecture Invariants

Defined in [`archive/SPEC.md`](archive/SPEC.md) and enforced across the codebase:

1. **PostgreSQL is the job queue and single source of truth.**
   - Job claiming uses `SELECT ... FOR UPDATE SKIP LOCKED` in `libs/ci/src/claim.ts`, enforcing runner label containment, trust boundaries, global fleet permissions, one-shot limits, and per-organization `max_concurrent_jobs` atomically.
   - Redis is strictly ephemeral (live log buffers, wake-up pub/sub, BullMQ email jobs); losing Redis never loses queued jobs or corrupts DAG state.
2. **Leases are fenced by `(job_id, runner_id, attempt)`.**
   - Every runner write (`Heartbeat`, `AppendLog`, `CreateArtifactUpload`, `ResolveCache`, `CreateCacheUpload`, `CommitCacheUpload`, `ReportJobResult`) checks `holdsLease` (`status = 'RUNNING' AND runner_id = ? AND attempt = ? AND lease_expires_at > now()`).
   - A runner whose lease expires or loses heartbeats for 45 seconds self-aborts locally and cannot clobber a newer attempt.
3. **Runners connect outbound only.**
   - `ci-agent` never opens inbound listening sockets; it long-polls `ClaimJob` over Connect RPC and receives cancellation/abort signals via `Heartbeat` and `AppendLog` responses.
4. **Three separate authentication planes.**
   - Control plane user sessions (Better Auth cookies + org RBAC), runner gateway bearer tokens (`umbra_run_*`), and platform admin privileges never share middleware or token prefixes.
5. **Strict multi-tenancy.**
   - Every CI table carries `organization_id` and composite foreign keys (`(organization_id, id)`) preventing cross-tenant references even at the database layer.

---

## 3. Monorepo Workspace Map

### Applications (`apps/` & `agent/`)

| Component | Package / Language | Default Port | Responsibility |
| :--- | :--- | :---: | :--- |
| `apps/server` | `@umbra/server` (Bun + Elysia) | `3000` | Auth mount, projects, secrets, pipelines, jobs, SSE log streaming, artifacts, runners, audit logs, notification channels, GitHub OAuth/webhooks, `/metrics`. |
| `apps/runner-gateway` | `@umbra/runner-gateway` (Bun + Connect) | `3001` | Unary Connect RPC server for `ci-agent`: registration, long-poll job claiming, lease heartbeats, log ingestion, presigned artifact/cache URLs, job completion, instant offline reporting. |
| `apps/worker` | `@umbra/worker` (Bun) | optional metrics | Background loops: job sweeper (expired leases, run/queue timeouts, stale runners), GitHub check-run status reporter, log archiver, outbound notification dispatcher, retention pruner, BullMQ verification emails. |
| `apps/ec2-scaler` | `@umbra/ec2-scaler` (Bun + AWS SDK) | optional metrics | Scales ephemeral global EC2 runners on queued demand with Spot-to-On-Demand fallback, single-use registration tokens, fleet caps, and scale-to-zero cooldown. |
| `apps/web` | `web` (TanStack Start + React 19) | `5173` | Dashboard UI: org switcher & invite inbox, projects/autocomplete, DAG visualization, ANSI grouped live log viewer, attempt history, secrets, caches, runners, notifications, audit log, platform admin console. |
| `agent/` | `umbra/agent` (Go 1.24+) | none | Standalone runner binary (`ci-agent`): host capability discovery, DinD provisioning & teardown, clone container, service containers, step conditions, cross-job artifacts, streaming workspace caches, secret masking, spot watcher, Ed25519 self-update. |

### Shared Libraries (`libs/`)

| Package | Responsibility |
| :--- | :--- |
| `@libs/database` | Drizzle ORM schema (`ci.ts`, `auth.ts`), Bun SQL client, UUIDv7 helpers, migrations. |
| `@libs/auth` | Better Auth org RBAC statements & roles (`owner`, `admin`, `member`). |
| `@libs/ci` | Core domain logic: YAML parser & trigger globs, DAG planning, job claim/lease/sweeper, AES-256-GCM secret encryption, workspace caches, audit logs, SSRF-safe notifications, GitHub reporting, retention, metrics. |
| `@libs/github` | GitHub App JWT/installation tokens, repository discovery, HMAC webhook verification, check-run client. |
| `@libs/storage` | Bun native S3 client (SeaweedFS/AWS S3), Redis Streams live log buffer + archival, Redis job wakeup hub, RS256 BuildKit registry token minting. |
| `@libs/proto` | `runner.proto` and generated TypeScript Connect/Protobuf stubs (Go stubs live in `agent/internal/proto/runnerv1`). |
| `@libs/logger` | Pino structured logger with automatic secret/PII redaction. |
| `@libs/metrics` | Zero-dependency Prometheus text metrics registry. |
| `@libs/queue` / `@libs/events` | BullMQ wrapper and typed background job contracts (verification emails). |

---

## 4. End-to-End Execution Lifecycles

### Pipeline Trigger to Completion

```mermaid
sequenceDiagram
  participant GH as GitHub / User
  participant API as apps/server
  participant PG as PostgreSQL
  participant GW as runner-gateway
  participant Agent as Go ci-agent
  participant S3 as SeaweedFS / S3
  participant Worker as apps/worker

  GH->>API: Push / PR Webhook (or Manual Trigger)
  API->>GH: Fetch .umbra/pipeline.yml (+ PR files if paths filter)
  API->>PG: Parse YAML, filter `on:`, cancel superseded `concurrency`, insert pipeline + DAG jobs
  API->>GW: Redis wake-up signal
  Agent->>GW: ClaimJob (long-poll)
  GW->>PG: FOR UPDATE SKIP LOCKED claim + attempt++
  GW->>S3: Presign GET for upstream input_artifacts
  GW-->>Agent: JobAssignment (steps, services, caches, secrets, tokens)
  Agent->>Agent: Provision network/volumes -> DinD -> Clone -> Artifacts -> Cache Restore -> Services -> Steps
  loop Every 10s / log batch
    Agent->>GW: Heartbeat / AppendLog (masked)
    GW-->>Agent: CONTINUE | CANCEL | ABORT
  end
  Agent->>S3: Cache Save + Artifact PUT
  Agent->>GW: ReportJobResult
  GW->>PG: Advance DAG -> Queue children / Roll up terminal pipeline status -> Enqueue notifications
  Worker->>GH: Create/Update Check Run (with details_url)
  Worker->>S3: Archive log chunks -> single NDJSON object
```

### Job Sandbox Lifecycle (`agent/internal/dind/engine.go`)

Every claimed job executes in strict order inside an isolated per-job Docker bridge network (`job-<id>-net`) and ephemeral Docker volumes (`work`, `certs-ca`, `certs-client`, `docker-data`), with `defer teardown` always cleaning up even on cancellation or panic:

1. **Provision**: Create isolated bridge network and 4 labeled volumes (`ci.managed=true`, `ci.job_id`, `ci.attempt`, `ci.runner_id`).
2. **DinD**: Start isolated `docker:dind` daemon (mode selected by host isolation tier) and wait up to 45s for mTLS client certs + `docker info` health probe.
3. **Clone**: Ephemeral unprivileged `alpine/git` container fetches exact `commit_sha` (supporting both SHA-1 and SHA-256 Git OIDs) using a short-lived token never written to `.git/config`.
4. **Input Artifacts** (`artifacts-download`): Download upstream `needs:` artifacts via presigned URLs, validate path confinement, and extract into `/workspace` via `CopyToContainer`.
5. **Cache Restore** (`cache-restore`): Resolve `${{ hashFiles(...) }}` keys, call `ResolveCache`, sanitize tar entries/symlinks against traversal, and extract into `/workspace` (best-effort).
6. **Services** (`services`): Start up to 5 unprivileged sidecar containers on `job-<id>-net` with DNS aliases (`postgres`, `redis`, etc.), bounded resources, zero mounts/secrets, and Docker healthcheck / BusyBox TCP port readiness probes.
7. **Steps**: Execute each eligible step (`when: on_success | on_failure | always`) in an unprivileged container mounting `/workspace` and read-only `/certs/client`, streaming masked output to `AppendLog`.
8. **Cache Save & Artifact Upload**: On success, pack matched cache paths to a temp `.tar.gz`, upload & commit via `CreateCacheUpload`/`CommitCacheUpload` (skipping exact hits), then upload `artifacts.paths` via `CreateArtifactUpload`.
9. **Teardown**: Force-remove all containers in reverse order (plus label sweep), remove the bridge network, and delete all four volumes.

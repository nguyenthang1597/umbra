# System Implementation Blueprint: Multi-Tenant Distributed CI Platform (v2)

You are implementing a production-grade, multi-tenant CI platform supporting heterogeneous runners (local developer machines, persistent VPS/on-prem servers, and ephemeral AWS EC2 Spot/On-Demand fleets) with Docker-in-Docker (DinD) job isolation.

Follow every architectural invariant and phased milestone below. Do not take shortcuts that weaken tenant isolation, lease safety, or container sandboxing. See [section 8](#8-changes-from-v1) for what changed since v1 and why.

---

## 1. Tech Stack & Repository Layout

A **Bun workspaces monorepo** (Turborepo) for the TypeScript control plane and a **Go module** for the Runner Agent.

```text
/
├── apps/
│   ├── server/          # Elysia HTTP API, Better Auth, SCM webhooks, SSE log streaming
│   ├── runner-gateway/  # Runner-facing RPC: register, claim, heartbeat, logs, results
│   ├── worker/          # BullMQ processors, lease/timeout sweeper, SCM status reconciler
│   ├── ec2-scaler/      # Watches the job queue and manages the EC2 fleet
│   └── web/             # Dashboard (TanStack Start)
├── libs/
│   ├── auth/            # Organization RBAC statements and roles
│   ├── ci/              # Pure domain logic: pipeline parsing, DAG, claim, leases, crypto
│   ├── database/        # Drizzle schema, migrations, typed client
│   ├── events/          # BullMQ job contracts
│   ├── logger/          # Pino logger with PII redaction
│   ├── proto/           # runner.proto and generated TS stubs
│   └── queue/           # BullMQ wrappers
├── agent/               # Go static binary (cmd/ci-agent, internal/...)
└── infra/
    ├── docker/compose.dev.yaml
    └── ec2/
```

### Required Versions & Packages

- **Runtime & HTTP:** Bun + `elysia` 2, `@elysia/openapi`.
- **Auth:** `better-auth` + `@better-auth/drizzle-adapter` with the `admin`, `organization`, and `openAPI` plugins; `transaction: true` on the adapter.
- **Data:** `drizzle-orm` + **PostgreSQL 18** (native `uuidv7()`), Redis 8 (`ioredis`) for BullMQ, live log streams, and wake-up signals, and an S3-compatible store (SeaweedFS in development, AWS S3 in production).
- **Runner protocol:** [Connect](https://connectrpc.com) from one protobuf contract (`@connectrpc/connect`, `connectrpc.com/connect`).
- **Runner Agent:** the Go version pinned in `agent/go.mod`, `github.com/moby/moby/client` and `github.com/moby/moby/api` (never the deprecated `github.com/docker/docker`), and an Aho-Corasick streaming secret masker.

There is **no RabbitMQ**. Job dispatch is a PostgreSQL query (section 2.1). BullMQ is only for side effects that can be retried or recomputed (email, notifications); it never decides what a job's state is.

---

## 2. Non-Negotiable Architecture Invariants

### 2.1 PostgreSQL is the job queue and the single source of truth

A claim is one transaction. Eligibility is label containment, so any combination of OS, architecture, provider, isolation tier, and custom labels works without routing keys.

```sql
UPDATE jobs SET
  status = 'RUNNING', runner_id = $runner, attempt = attempt + 1,
  started_at = now(), lease_expires_at = now() + interval '60 seconds'
WHERE id = (
  SELECT id FROM jobs
  WHERE status = 'QUEUED'
    AND ($runner_org IS NULL OR organization_id = $runner_org)
    AND required_tags <@ $runner_labels
  ORDER BY priority DESC, queued_at
  FOR UPDATE SKIP LOCKED
  LIMIT 1
)
RETURNING *;
```

- The same transaction inserts the `job_attempts` row and enforces the organization's concurrency limit (serialize per organization, e.g. by locking its `organization_limits` row, before counting `RUNNING` jobs).
- A global runner additionally filters on trust and `allow_global_fleet` (sections 2.5 and 2.6).
- Idle runners long-poll `ClaimJob`. A Redis publish after enqueue wakes the poll early; a missed message only costs one poll interval, so correctness never depends on Redis.

### 2.2 Leases are fenced by attempt

- The agent heartbeats every 10s. Each heartbeat extends the lease to `now() + 60s`.
- **Every** runner write (heartbeat, log chunk, artifact URL, result) is conditional on `job_id`, `runner_id`, `attempt`, and `status = 'RUNNING'`. A stale runner gets `ABORT` and changes nothing.
- An agent that has had no successful heartbeat for 45s kills the job itself, before the server can hand it to anyone else.
- The sweeper handles lease expiry (requeue if `attempt < max_attempts`, else `FAILED`), `timeout_seconds` (`TIMED_OUT`), and `queue_timeout_seconds` (`TIMED_OUT`).
- **Only infrastructure failures are retried** (lost lease, spot interruption, runner crash). A non-zero step exit is `FAILED` and is not retried automatically.

### 2.3 Job and pipeline state

- Job: `PENDING → QUEUED → RUNNING → SUCCEEDED | FAILED | CANCELED | TIMED_OUT`, plus `PENDING → SKIPPED`.
- A job reaching a terminal state is processed in **one transaction that first locks its pipeline row** (`SELECT ... FOR UPDATE`): queue the children whose parents all succeeded, mark descendants of failed, canceled, or skipped jobs `SKIPPED`, then recompute the pipeline status. Without the lock, two parents finishing at once can each see the other as unfinished and leave the child `PENDING` forever.
- Cancellation sets `cancel_requested_at`. Unstarted jobs become `CANCELED` at once; running jobs receive `CANCEL` in their next heartbeat response and are finalized by the runner's report or by lease expiry. A job with a cancel request is never requeued.

### 2.4 Runners connect outbound only

- Runners reach only `apps/runner-gateway` (and object storage and the registry) over HTTPS on port 443. PostgreSQL and Redis are never exposed.
- All RPCs are **unary** (claim is a long-poll; control signals ride on heartbeat responses). One transport therefore works through HTTP/1.1 corporate proxies, with no separate fallback adapter.

### 2.5 Three separate auth planes

- **Human UI / CLI (`/v1/*`, `/v1/auth/*`):** Better Auth sessions + organization RBAC.
- **Runner gateway:** bearer runner tokens, stored as SHA-256 hashes, bound to one organization or `scope = 'global'`. Never Better Auth cookies.
  - A **one-shot** token (ephemeral EC2) can claim exactly one job. After the claim it authorizes only that `(job_id, attempt)`. Jobs on such a VM are effectively root on it and can read anything the agent holds, including User Data.
- **SCM webhooks (`/webhooks/github`):** a GitHub App. Verify HMAC-SHA256 over the **raw** body in constant time. Reject a repeated `X-GitHub-Delivery` or a repeated body, since the signature does not cover the header. Linking an installation to an organization requires an authenticated organization admin who also administers the GitHub account it is installed on; merely seeing the installation is not proof.

### 2.6 Untrusted code

Every pipeline has a `trust` level. Pull requests from forks are `untrusted`. Pushes and manual runs of the repository's own branches and tags are `trusted`, because only someone with write access can put code there; a pull request between such branches is already covered by its push. A manual run names a branch or tag, never a commit or a pipeline file, which could point at untrusted code.

Untrusted jobs:

- receive **no secrets** and no SCM token with write access;
- run only on one-shot `dind-vm` runners;
- may read the default branch's build cache but write only to a cache scope private to that pull request, so they cannot poison trusted builds.

### 2.7 Strict multi-tenancy

- Every CI table carries `organization_id` (nullable only for global runners and their registration tokens). `webhook_deliveries` is exempt: it is recorded before a tenant is known.
- Children reference parents with **composite foreign keys** that include `organization_id`, so the database rejects a cross-tenant reference even if application code is wrong. The exception is `runner_id`: global runners have no organization, so the claim query enforces eligibility.
- Resolve `organizationId` from the session's `activeOrganizationId`, re-checking membership. Never trust it from a request body.
- Prefix all object keys and cache repositories with `<organization_id>/<project_id>/`.
- Enforce per-organization limits: concurrent jobs, maximum job duration, artifact and log size, and whether it may use the global fleet.

### 2.8 Docker-in-Docker security boundaries

- **Never** mount the host `/var/run/docker.sock` into any job container. Step containers are never privileged.
- Isolation tier per host:
  - `dind-vm`: one-shot EC2 VM. `--privileged` DinD allowed; the hypervisor is the boundary. Terminate after one job.
  - `dind-sysbox`: persistent hosts. `--runtime=sysbox-runc`, not privileged.
  - `dind-rootless`: persistent hosts whose **host daemon is itself rootless**. `docker:dind-rootless` still requires `--privileged`, so on a rootful daemon it is not an isolation boundary and is rejected.
- A host that supports none of these (including Docker Desktop without sysbox) is refused at registration.
- Each job gets its own resources labeled `ci.managed=true`, `ci.job_id`, `ci.attempt`, `ci.runner_id`:
  - network `job-{id}-net`;
  - volumes `job-{id}-work`, `job-{id}-certs-ca`, `job-{id}-certs-client`, `job-{id}-docker-data` (`/var/lib/docker`, never shared between jobs).
- Step containers get **only** `certs-client`, read-only. The CA private key never reaches a step. Connect with `DOCKER_HOST=tcp://dind-{id}:2376`, `DOCKER_TLS_VERIFY=1`, `DOCKER_CERT_PATH=/certs/client`.
- Always set `--cpus`, `--memory`, `--pids-limit`; pass `--mtu` (default 1450, configurable) and `--registry-mirror` to `dockerd`. Pin the DinD image by digest to a currently supported Docker release.
- On every Linux host, `DOCKER-USER` rules block job subnets from `169.254.0.0/16` and private address ranges, excepting the job's own network and the registry mirror.
- EC2: IMDSv2 required with `HttpPutResponseHopLimit=1`, and an instance profile with **no permissions**, because a privileged job can reach IMDS from the host.

### 2.9 Logs, artifacts, cache, and secrets

- Never insert log lines into PostgreSQL.
- The agent masks secrets (raw, Base64, URL-encoded, and each line of multi-line values) across chunk boundaries before sending 16–32 KB chunks. Masking is a safety net, not a boundary: a job can always transform a secret, hence section 2.6.
- Chunks are identified by `(job_id, attempt, seq)` and are idempotent to resend.
- Live logs go to a capped **Redis Stream** per attempt, so SSE clients replay from the start or resume with `Last-Event-ID` (Pub/Sub would drop earlier output). Chunks are also stored as objects and compacted into one immutable archive when the attempt ends.
- Artifacts upload and download directly against object storage with short-lived presigned URLs, requested at upload time.
- BuildKit cache uses the **registry** backend (`type=registry`) with short-lived tokens scoped to the job's cache repositories. BuildKit's S3 backend needs real credentials and cannot use presigned URLs.
- Secrets use AES-256-GCM envelope encryption: a data key per value, wrapped by a versioned key-encryption key, with `(organization_id, project_id, key)` as additional authenticated data. A job receives only the secrets it names, at claim time.

---

## 3. Pipeline File

`.umbra/pipeline.yml`, read through the SCM API at the triggering `commit_sha`.

```yaml
version: 1
jobs:
  build:
    runs_on: [os:linux, arch:amd64]
    timeout_minutes: 30
    steps:
      - name: compile
        image: docker:cli
        run: docker build -t app .
    artifacts:
      paths: [dist/**]
  test:
    needs: [build]
    runs_on: [os:linux]
    secrets: [NPM_TOKEN]
    steps:
      - name: unit
        image: oven/bun:1
        run: bun test
```

Validate with zod before writing anything: unknown keys, duplicate names, missing `needs` targets, cycles, and more than 100 jobs or 256 KB are errors. An invalid file produces a `FAILED` pipeline with a readable `error`, reported back to the SCM.

---

## 4. Data Model & RBAC

### Organization permissions (`libs/auth/src/permissions.ts`)

Extend Better Auth's `defaultStatements` without dropping any defaults:

- `project`: `create`, `read`, `update`, `delete`
- `pipeline`: `trigger`, `cancel`, `read`
- `runner`: `register`, `revoke`, `read`
- `secret`: `create`, `read-meta`, `rotate`, `delete`

Roles: `owner` has everything; `admin` has everything except `project:delete` and `secret:delete` (and the Better Auth owner-only defaults); `member` has `project:read`, all `pipeline` actions, `runner:read`, `secret:read-meta`. Platform `admin` (Better Auth `admin` plugin) manages the global fleet (`/v1/admin/fleet/*`), users, and EC2 configuration.

### CI tables (`libs/database/src/schema/ci.ts`)

- `organization_limits` — concurrency, duration, global-fleet opt-in
- `scm_installations` — GitHub App installation ↔ organization
- `projects` — repository identity and default branch
- `pipelines` — `commit_sha`, `ref`, `trigger_type`, `trust`, `status`, `error`
- `jobs` — `status`, `required_tags`, `spec` (steps, secret names, artifact paths), `priority`, lease, attempt counters, timeouts
- `job_dependencies` — both ends constrained to the same pipeline
- `job_attempts` — runner, timing, exit code, failure reason, `log_uri` (retries never overwrite history)
- `artifacts`
- `runners` — `scope`, `provider`, `isolation_tier`, `labels`, `is_one_shot`, token hash, heartbeat
- `runner_registration_tokens`
- `secrets`
- `webhook_deliveries` — replay protection

`runners.labels` always includes the derived `os:`, `arch:`, `provider:`, and `isolation:` labels. The gateway derives `provider:` and `isolation:` from what it has verified, never from user-supplied labels.

---

## 5. Phased Execution Plan

Complete and verify each phase before the next.

### Phase 1: Foundation & Database Schema

- Workspaces, strict TypeScript, Compose (PostgreSQL 18, Redis 8).
- Better Auth with `admin`, `organization`, and custom CI permissions.
- CI tables and migrations.
- **Verification:** `bun run db:migrate` succeeds on an empty database; `bun test` covers the permission matrix and, with `TEST_DATABASE_URL` set, the tenant constraints.

### Phase 2: Domain Logic & Control Plane API

- `libs/ci`: pipeline parsing, DAG transitions, claim, sweeper, secret encryption.
- Elysia macros: `auth`, `platformAdmin`, `requireOrgPermission`.
- REST: projects, secrets, manual and webhook triggers (pipeline, jobs, and dependencies in one transaction), cancellation, registration tokens.
- GitHub App: installation linking, webhook intake, check-run reporting. A reconciler in `apps/worker` repairs any status that failed to send.
- **Verification (real PostgreSQL):** a diamond DAG queues only `build`, then unlocks in order; concurrent parent completions always unlock the child; concurrent claims never give one job to two runners; a failed parent ends the pipeline with descendants `SKIPPED`; a stale attempt cannot write.

### Phase 3: Runner Gateway & Protocol

- `libs/proto/runner.proto`, unary RPCs: `RegisterRunner`, `ClaimJob`, `Heartbeat`, `AppendLog`, `CreateArtifactUpload`, `ReportJobResult`.
- Add SeaweedFS to Compose; log streams, archival, and `GET /v1/jobs/:id/logs/stream`.
- **Verification:** a mock runner registers, claims, streams logs visible over SSE (including when the client connects late), renews, is canceled mid-job, and is rejected after its lease expires.

### Phase 4: Go Runner Agent

- `config.toml` + env overrides + `--once`.
- Discovery: OS/arch/CPU/RAM/disk, Docker `/info` for sysbox or rootless, IMDSv2 probe.
- Execution engine: provision, start DinD and wait for TLS, clone in an isolated init container (with a short-lived read-only SCM token that is not left in the workspace), run steps, mask and ship logs, upload artifacts, always tear down (success, failure, panic, or cancel).
- Orphan janitor, spot interruption watcher (release the job as an infrastructure failure), graceful signals, Ed25519-verified self-update on persistent hosts.
- Add a registry and pull-through mirror to Compose.
- **Verification:** end to end, a job runs `docker build` inside DinD, secrets show as `[MASKED]`, and no containers, networks, or volumes remain after completion or cancellation. Confirm the `dind-rootless` tier actually works on a rootless host daemon before enabling it.

### Phase 5: EC2 Fleet & Hardening

- `apps/ec2-scaler` with `@aws-sdk/client-ec2`: compare eligible `QUEUED` jobs in PostgreSQL with idle and booting runners; launch from a pre-baked AMI (Spot, On-Demand fallback on `InsufficientInstanceCapacity`) with a single-use registration token; respect a maximum fleet size; terminate instances that are idle past the cooldown, have finished their job, or never registered.
- `infra/ec2/`: launch template, firewall rules, XFS `pquota` instance store, `systemd` units (and a `launchd` plist for macOS).
- **Verification:** mocked-SDK tests for fallback, token single use, fleet cap, scale to zero, and User Data rendering.

### Phase 6: Dashboard & Operations

- Replace the starter template in `apps/web` with projects, pipeline DAG view, live logs, runners, secrets, and members.
- Metrics: queue wait time, claim latency, lease expiries, fleet size. Structured logs carry `job_id` and `attempt`.
- Configurable retention for logs, artifacts, caches, and `webhook_deliveries`.

---

## 6. Working Rules for the AI Agent

- Do not skip tests or hardcode secrets; validate all environment variables with a schema at startup.
- Keep domain logic pure and testable outside transport handlers. Test anything that relies on locking against a real PostgreSQL, not a mock.
- After each phase run `bun run typecheck`, `bun test` (via `bun run test`), and `go test ./...` once `agent/` exists, then report verified results and open blockers.

---

## 7. Open Decisions

- Whether organizations may let untrusted jobs run on their own `dind-sysbox` runners (currently no).
- Whether fork pull requests need maintainer approval before running at all.
- SCM providers beyond GitHub.
- Matrix builds and conditional jobs (`if:`) are out of scope for pipeline file version 1.

---

## 8. Changes from v1

The original v1 draft is preserved in git history (`SPEC.v1.md`, removed after v2 superseded it).

| v1                                            | Problem                                                                                                          | v2                                                |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| RabbitMQ + outbox + DLX                       | A routing key forces provider and tier to be chosen at publish time and cannot express arbitrary `required_tags` | PostgreSQL `SKIP LOCKED` claim                    |
| Lease without fencing                         | A partitioned runner could overwrite a retried job                                                               | Writes conditional on `attempt`; agent self-abort |
| DAG unlock only on success                    | Descendants of a failure stay `PENDING`; concurrent parents race                                                 | `SKIPPED` state, pipeline row lock                |
| `dind-rootless` required, privileged rejected | Contradiction: rootless DinD needs `--privileged`                                                                | Requires a rootless host daemon                   |
| One `certs` volume                            | Exposes the CA key to steps                                                                                      | Separate CA and client volumes                    |
| BuildKit cache via presigned S3               | Not supported by BuildKit                                                                                        | Registry cache with scoped tokens                 |
| No untrusted-code model                       | Fork pull requests could steal secrets or poison caches                                                          | Trust levels                                      |
| Global runner token on a job VM               | A root job could claim other tenants' jobs                                                                       | One-shot tokens                                   |
| Redis Pub/Sub logs                            | Late SSE clients miss output                                                                                     | Redis Streams with resume                         |
| gRPC streams + separate fallback              | Two transports to maintain                                                                                       | Unary Connect RPCs                                |
| No SCM access or status reporting             | Cannot clone private repos or show results                                                                       | GitHub App                                        |
| No pipeline format                            | Parser behavior undefined                                                                                        | Section 3                                         |
| `secrets(ciphertext, iv)`                     | Envelope encryption needs a wrapped key and key version                                                          | Full envelope columns                             |
| `packages/`, PostgreSQL 16                    | Did not match the repository                                                                                     | `libs/`, PostgreSQL 18                            |

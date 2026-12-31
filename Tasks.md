# Tasks

Tracks the plan in [`SPEC.md`](SPEC.md). A box is ticked only once it has been verified.

## Phase 1: Foundation & Database Schema

- [x] Bun workspaces, Turborepo, strict TypeScript
- [x] Compose: PostgreSQL 18 and Redis 8
- [x] Better Auth with `admin`, `organization`, and `openAPI` plugins
- [x] Custom CI permissions and roles (`libs/auth`)
- [x] CI tables, tenant constraints, and migration (`libs/database`)
- [x] Verification: migrations apply to an empty database; permission and tenant-constraint tests

## Phase 2: Domain Logic & Control Plane API

### 2a. Domain logic (`libs/ci`)

- [x] Pipeline file parsing and validation
- [x] Pipeline creation: pipeline, jobs, and dependencies in one transaction
- [x] DAG advancement and pipeline status rollup
- [x] Job claim: labels, trust, global fleet, one-shot, concurrency limit
- [x] Lease renewal and job results, fenced by attempt
- [x] Cancellation
- [x] Sweeper: lost leases, run timeouts, queue timeouts
- [x] Secret envelope encryption
- [x] Verification against real PostgreSQL

### 2b. Control plane API (`apps/server`, `apps/worker`)

- [x] Macros: `orgPermission`, `platformAdmin`
- [x] Config: key-encryption keys, separate from the Better Auth `SECRETS`
- [x] Projects CRUD
- [x] Secrets endpoints
- [x] Manual pipeline trigger, read, and cancel endpoints
- [x] Runner registration token issuance
- [x] Sweeper loop in `apps/worker`
- [x] GitHub App: installation linking
- [x] GitHub webhook intake with HMAC check and replay protection
- [x] GitHub check-run reporting with retries
- [x] Verification: API and worker end to end, against a fake GitHub
- [ ] Verification against a real GitHub App (needs one to be registered)

## Phase 3: Runner Gateway & Protocol — next

- [ ] `libs/proto/runner.proto` and generated stubs
- [ ] `apps/runner-gateway`: register, claim (long-poll), heartbeat, result
- [ ] Redis wake-up on enqueue
- [ ] SeaweedFS in Compose
- [ ] Log ingestion to Redis Streams, archival to object storage
- [ ] SSE log endpoint with `Last-Event-ID` resume
- [ ] Artifact upload URLs
- [ ] Runner list and revoke endpoints
- [ ] Verification with a mock runner

## Phase 4: Go Runner Agent (`agent/`)

- [ ] CLI, `config.toml`, env overrides, `--once`
- [ ] Host discovery and isolation tier detection
- [ ] DinD engine: provision, TLS, clone, run steps, teardown
- [ ] Secret masking and log shipping
- [ ] BuildKit registry cache with scoped tokens
- [ ] Artifact upload
- [ ] Orphan janitor, spot watcher, graceful shutdown
- [ ] Ed25519-verified self-update
- [ ] Registry and pull-through mirror in Compose
- [ ] End-to-end verification, including the rootless tier

## Phase 5: EC2 Fleet & Hardening

- [ ] `apps/ec2-scaler` with Spot to On-Demand fallback, fleet cap, scale to zero
- [ ] `infra/ec2`: launch template, firewall rules, XFS quotas, service units
- [ ] Mocked-SDK tests

## Phase 6: Dashboard & Operations

- [ ] Replace the starter template in `apps/web`
- [ ] Metrics and structured logs
- [ ] Retention for logs, artifacts, caches, and webhook deliveries

## Known issues and follow-ups

- [ ] Set `ENCRYPTION_KEYS` in the local `.env`; the server will not start without it
- [ ] Apply both CI migrations to the local development database (`bun run db:migrate`)
- [ ] Admin endpoint for organization limits (`allow_global_fleet` is SQL only)
- [ ] Handle GitHub `installation` events (uninstalled or suspended)
- [x] Verification email could not be resent while the previous job was retained
- [x] A queueing failure could log the verification URL and token
- [x] RabbitMQ development ports listened on all interfaces
- [ ] Verification email job has no recipient or link, and the worker only logs
- [ ] `bun run lint` fails in `apps/web` (import order)
- [ ] `drizzle-orm` and `drizzle-kit` installed at `rc.5`, `package.json` asks for `^rc.6`
- [ ] `createDb` passes `idleTimeout: 10_000`, which `Bun.SQL` reads as seconds
- [ ] Remove the unused RabbitMQ service from Compose

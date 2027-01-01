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
- [x] Verification against a real GitHub App (needs one to be registered)

## Phase 3: Runner Gateway & Protocol

- [x] `libs/proto/runner.proto` and generated stubs
- [x] `apps/runner-gateway`: register, claim (long-poll), heartbeat, result
- [x] Redis wake-up on enqueue
- [x] SeaweedFS in Compose
- [x] Log ingestion to Redis Streams, archival to object storage
- [x] SSE log endpoint with `Last-Event-ID` resume
- [x] Artifact upload URLs
- [x] Runner list and revoke endpoints
- [x] Verification with a mock runner

## Phase 4: Go Runner Agent (`agent/`)

- [x] CLI, `config.toml`, env overrides, `--once`
- [x] Host discovery and isolation tier detection
- [x] DinD engine: provision, TLS, clone, run steps, teardown
- [x] Secret masking and log shipping
- [x] BuildKit registry cache with scoped tokens
- [x] Artifact upload
- [x] Orphan janitor, spot watcher, graceful shutdown
- [x] Ed25519-verified self-update
- [x] Registry and pull-through mirror in Compose
- [x] End-to-end verification, including the rootless tier

## Phase 5: EC2 Fleet & Hardening

- [x] `apps/ec2-scaler` with Spot to On-Demand fallback, fleet cap, scale to zero
- [x] `infra/ec2`: launch template, firewall rules, XFS quotas, service units
- [x] Mocked-SDK tests

## Phase 6: Dashboard & Operations

- [x] Replace the starter template in `apps/web`
- [x] Metrics and structured logs
- [x] Retention for logs, artifacts, caches, and webhook deliveries

## Known issues and follow-ups

- [x] Set `ENCRYPTION_KEYS` in the local `.env`; the server will not start without it
- [x] Apply CI migrations to the local development database (`bun run db:migrate`)
- [x] Add `S3_*` variables from `.env.example` to the local `.env` before starting `apps/runner-gateway`
- [x] Admin endpoint for organization limits (`allow_global_fleet` is SQL only)
- [x] Handle GitHub `installation` events (uninstalled or suspended)
- [x] Verification email could not be resent while the previous job was retained
- [x] A queueing failure could log the verification URL and token
- [x] RabbitMQ development ports listened on all interfaces
- [x] Verification email job has no recipient or link, and the worker only logs
- [x] `bun run lint` fails in `apps/web` (import order)
- [x] `drizzle-orm` and `drizzle-kit` installed at `rc.5`, `package.json` asks for `^rc.6`
- [x] `createDb` passes `idleTimeout: 10_000`, which `Bun.SQL` reads as seconds
- [x] Remove the unused RabbitMQ service from Compose

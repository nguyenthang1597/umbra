# Umbra

Multi-tenant distributed CI/CD platform built with Bun, TypeScript, Go, PostgreSQL 18, Redis 8, and SeaweedFS/S3.

## Documentation

Browse the full documentation index in [`docs/README.md`](docs/README.md):

| Guide | Contents |
| :--- | :--- |
| [**Architecture**](docs/architecture.md) | Component topology, invariants, workspace layout, and DinD job lifecycle |
| [**Data Model, RBAC & API**](docs/data-model-and-api.md) | PostgreSQL schema, job state machine, RBAC matrix, REST API, and Connect RPCs |
| [**Pipeline Reference**](docs/pipeline-reference.md) | Complete `.umbra/pipeline.yml` spec (`on:`, `concurrency:`, `cache:`, `services:`, `when:`, artifacts) |
| [**Security Model**](docs/security.md) | Auth planes, multi-tenancy, untrusted PR isolation, DinD sandboxing, encryption, and SSRF protection |
| [**Operations & Local Dev**](docs/operations.md) | Setup, ports, env vars, prod Compose, metrics/retention, EC2 fleet hardening, and key rotation |
| [**Technical Debt & Roadmap**](docs/technical-debt.md) | Prioritized technical debt inventory (P1–P3) and planned v2 capabilities |

Historical implementation specs and completed phase checklists are archived in [`docs/archive/`](docs/archive/SPEC.md).

## Workspace Layout

```
apps/
  server/          Elysia HTTP API, SSE live logs, webhooks, OpenAPI (@umbra/server)
  runner-gateway/  Connect RPC server for outbound runners           (@umbra/runner-gateway)
  worker/          Sweeper, log archiver, GitHub checks, notifs      (@umbra/worker)
  ec2-scaler/      AWS EC2 Spot/On-Demand ephemeral fleet autoscaler (@umbra/ec2-scaler)
  web/             TanStack Start + React 19 dashboard               (web)
agent/             Standalone Go runner binary (`ci-agent`) with DinD sandbox
libs/
  auth/            Organization RBAC statements and roles            (@libs/auth)
  ci/              YAML parser, DAG, claims, leases, caches, audit, notifications (@libs/ci)
  database/        Drizzle schema, migrations, Bun SQL client        (@libs/database)
  events/          Shared BullMQ job contracts                       (@libs/events)
  github/          GitHub App client and signed webhook parser       (@libs/github)
  logger/          Pino structured logger with PII redaction         (@libs/logger)
  metrics/         Prometheus metrics registry                       (@libs/metrics)
  proto/           Protobuf/Connect contract (`runner.proto`)        (@libs/proto)
  queue/           BullMQ queue/worker wrappers                      (@libs/queue)
  storage/         S3/SeaweedFS client, Redis log streams, BuildKit tokens (@libs/storage)
infra/             Local Docker Compose stack & EC2 host hardening scripts
scripts/           Local GitHub App setup, Smee forwarders, notification test server
docs/              Architecture, API, pipeline reference, security, ops, technical debt
```

## Quick Start

```bash
bun install
docker compose -f infra/docker/compose.dev.yaml up -d
cp .env.example .env
# Generate ENCRYPTION_KEYS=1:<base64> via: openssl rand -base64 32
bun run db:migrate
bun run dev
```

- Dashboard: `http://localhost:5173`
- API & OpenAPI: `http://localhost:3000` (`/v1/openapi`)
- Runner Gateway (Connect RPC): `http://localhost:3001`

### Local GitHub App & Notification Testing

```bash
bun run github:setup      # register a local GitHub App + Smee channel and write .env
bun run github:webhooks   # forward GitHub webhooks from Smee -> localhost:3000
bun run noti:test-server  # local webhook receiver (:4100) + automatic Smee forwarder
```

## Common Commands

| Command | Description |
| :--- | :--- |
| `bun run dev` | Run all control-plane apps and web dashboard in watch mode |
| `bun run typecheck` | Type-check all 15 workspace packages |
| `bun run lint` | Run `oxlint` across the repository (`--deny-warnings` enforced) |
| `bun run test` | Run JS/TS tests (DB tests require `TEST_DATABASE_URL` + `TEST_REDIS_URL`) |
| `bun run db:generate` | Generate Drizzle SQL migrations from `libs/database/src/schema/` |
| `bun run db:migrate` | Apply pending migrations to `DATABASE_URL` |
| `bun run proto:generate` | Regenerate TypeScript Connect/Protobuf stubs |
| `bun run proto:generate:go` | Regenerate Go Connect/Protobuf stubs |
| `cd agent && go test -race ./...` | Run Go runner agent tests with race detector |

## License

Umbra is licensed under the **Business Source License 1.1 (BSL 1.1)** — see [`LICENSE`](LICENSE).

- **Free**: Non-production use (local evaluation, development, testing, and learning).
- **Paid**: Any production or commercial use (including hosted/managed CI offerings) requires a commercial license — contact `nguyenthang1597@gmail.com`.
- **Change Date**: Converts to **Apache License 2.0** on `2031-01-01`.

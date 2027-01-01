# Operations, Local Development & Deployment

---

## 1. Local Development Stack

### Prerequisites
- **Bun** `1.5+`
- **Go** `1.24+` (only required to build/test `agent/`)
- **Docker** (rootless Docker recommended for running `ci-agent` locally)
- **protoc** + `protoc-gen-go` + `protoc-gen-connect-go` (only when modifying `libs/proto/runner.proto`)

### Bootstrap Commands

```bash
# 1. Install workspace dependencies
bun install

# 2. Start backing services (PostgreSQL 18, Redis 8, SeaweedFS S3, Registry + Mirror, pgAdmin)
docker compose -f infra/docker/compose.dev.yaml up -d

# 3. Configure environment
cp .env.example .env
# Generate a 32-byte encryption key for ENCRYPTION_KEYS=1:<base64>
openssl rand -base64 32

# 4. Apply database migrations
bun run db:migrate

# 5. Start all control-plane apps & dashboard in watch mode
bun run dev
```

### Local Service Ports (`infra/docker/compose.dev.yaml` + `bun run dev`)

| Service | Address | Notes |
| :--- | :--- | :--- |
| Dashboard (`apps/web`) | `http://localhost:5173` | TanStack Start dev server |
| Control Plane API (`apps/server`) | `http://localhost:3000` | OpenAPI docs at `/v1/openapi`, metrics at `/metrics` |
| Runner Gateway (`apps/runner-gateway`) | `http://localhost:3001` | Connect RPC for `ci-agent` |
| PostgreSQL 18 | `127.0.0.1:5432` | Default dev DB: `umbra` |
| Redis 8 | `127.0.0.1:6379` | `noeviction` + AOF enabled |
| SeaweedFS S3 | `127.0.0.1:8333` | Bucket auto-created (`umbra`) |
| OCI BuildKit Registry / Mirror | `127.0.0.1:5000` / `5001` | Optional local cache & pull-through mirror |
| pgAdmin | `127.0.0.1:5050` | Preconfigured local Postgres connection |

### Local GitHub App, Runner Agent & Notification Testing

```bash
# Register a local GitHub App + Smee channel and write GITHUB_* to .env
bun run github:setup

# Forward GitHub webhooks from Smee -> http://localhost:3000/webhooks/github
bun run github:webhooks

# Start local notification receiver (:4100) + automatic Smee forwarder
bun run noti:test-server
# (Optional HMAC check: NOTI_TEST_SECRET=my-secret bun run noti:test-server)

# Build and run the Go runner agent
cd agent && go build -o bin/ci-agent ./cmd/ci-agent
./agent/bin/ci-agent -config agent/bin/local-runner.toml
```

> **Note on watch mode:** `bun --watch` inside `apps/*` does not always restart when sibling workspace packages (`libs/*`) change; restart `bun run dev` after editing shared libraries or applying migrations.

---

## 2. Environment Variables

All variables are documented in [`.env.example`](../.env.example).

| Group | Variables | Consumers |
| :--- | :--- | :--- |
| **Core** | `DATABASE_URL`, `REDIS_URL`, `ENV`, `PORT`, `BETTER_AUTH_URL`, `WEB_ORIGIN`, `TRUSTED_ORIGINS` | `server`, `worker`, `runner-gateway`, `ec2-scaler` |
| **Web Client** | `VITE_API_ORIGIN`, `VITE_GATEWAY_URL` | `web` |
| **Secrets & Crypto** | `SECRETS` (`v:token,...`), `ENCRYPTION_KEYS` (`v:base64,...`) | `server` (both), `runner-gateway` (`ENCRYPTION_KEYS`), `worker` (optional `ENCRYPTION_KEYS` for webhook HMAC signing) |
| **GitHub App** | `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_SLUG`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_WEBHOOK_PROXY_URL`, optional `GITHUB_API_URL` / `GITHUB_URL` | `server`, `worker`, `runner-gateway`, `scripts/*` |
| **Object Storage** | `S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | `server`, `runner-gateway`, `worker` |
| **Notifications** | `ALLOW_PRIVATE_WEBHOOK_URLS` (default `false`; dev/test only) | `server`, `worker` |
| **Rate Limiting** | `RATE_LIMIT_ENABLED` (`true`), `RATE_LIMIT_WINDOW_SECONDS` (`60`), `RATE_LIMIT_AUTH_MAX` (`30`), `RATE_LIMIT_TRIGGER_MAX` (`30`), `RATE_LIMIT_MUTATION_MAX` (`60`), `RATE_LIMIT_API_MAX` (`300`), `RATE_LIMIT_WEBHOOK_MAX` (`120`) | `server` |
| **Email (Resend)** | `RESEND_API_KEY`, `EMAIL_FROM`, `RESEND_API_URL` | `worker` |
| **BuildKit Cache** | `REGISTRY_URL`, `REGISTRY_TOKEN_PRIVATE_KEY`, `REGISTRY_TOKEN_ISSUER`, `REGISTRY_TOKEN_SERVICE` | `runner-gateway`, `worker` |
| **Retention** | `RETENTION_LOGS_DAYS` (30), `RETENTION_ARTIFACTS_DAYS` (14), `RETENTION_CACHES_DAYS` (7), `RETENTION_WEBHOOK_DELIVERIES_DAYS` (7), `RETENTION_AUDIT_LOGS_DAYS` (90), `RETENTION_NOTIFICATION_DELIVERIES_DAYS` (30), `RETENTION_INTERVAL_SECONDS` (3600), `RETENTION_BATCH_SIZE` (100) | `worker` |
| **Observability** | `METRICS_TOKEN`, `WORKER_METRICS_PORT`, `EC2_METRICS_PORT` | `server`, `worker`, `ec2-scaler` |
| **EC2 Autoscaler** | `AWS_REGION`, `EC2_GATEWAY_URL`, `EC2_AMI_ID`, `EC2_LAUNCH_TEMPLATE_ID`, `EC2_INSTANCE_TYPE`, `EC2_SUBNET_IDS`, `EC2_SECURITY_GROUP_IDS`, `EC2_MAX_FLEET_SIZE`, `EC2_PREFER_SPOT`, `EC2_IDLE_COOLDOWN_SECONDS`, `EC2_BOOT_TIMEOUT_SECONDS` | `ec2-scaler` |

---

## 3. Observability & Retention

- **Structured Logging (`@libs/logger`)**: JSON Pino logs in production (pretty in dev) with automatic redaction of authorization headers, cookies, tokens, and secret fields. Job logs attach `{ job_id, attempt }`.
- **Prometheus Metrics (`@libs/metrics`)**:
  - `apps/server`: `GET /metrics` (protected by `Authorization: Bearer <METRICS_TOKEN>` when configured).
  - `apps/worker` & `apps/ec2-scaler`: optional dedicated HTTP listener on `WORKER_METRICS_PORT` / `EC2_METRICS_PORT` exposing `/metrics` and `/healthz`.
  - Tracks job queue wait histograms, claim latency, lease expiries, run/queue timeouts, live DB gauges, and retention deletion counters.
- **Automated Retention (`libs/ci/src/retention.ts`)**: `apps/worker` periodically prunes expired archived logs (+ residual chunk objects), expired artifacts, expired/uncommitted workspace caches, expired BuildKit registry caches, webhook replay records, completed notification deliveries, and aged audit logs—deleting S3 objects before PostgreSQL rows so failures remain retryable.

---

## 4. Production Deployment, Fleet & Key Rotation Runbooks

### Self-Hosted Production Compose Stack (`infra/docker/compose.prod.yaml`)

Build and start the full control plane (PostgreSQL 18, Redis 8, SeaweedFS, one-shot Drizzle `migrate`, `server`, `runner-gateway`, `worker`, and `web`):

```bash
# Required in .env: POSTGRES_PASSWORD, SECRETS, ENCRYPTION_KEYS
docker compose -f infra/docker/compose.prod.yaml --env-file .env up -d --build

# Include Prometheus (:9090) + Grafana (:3005, pre-provisioned Umbra dashboard)
docker compose -f infra/docker/compose.prod.yaml --env-file .env --profile observability up -d --build

# Include AWS EC2 ephemeral runner autoscaler
docker compose -f infra/docker/compose.prod.yaml --env-file .env --profile ec2 up -d --build
```

Build standalone images directly:

```bash
docker build -f infra/docker/Dockerfile.control-plane --target server -t umbra-server:latest .
docker build -f infra/docker/Dockerfile.web \
  --build-arg VITE_API_ORIGIN=https://api.ci.example.com \
  --build-arg VITE_GATEWAY_URL=https://gw.ci.example.com \
  -t umbra-web:latest .
docker build -f infra/docker/Dockerfile.agent --build-arg VERSION=1.0.0 -t umbra-agent:latest .
```

### EC2 Ephemeral Runners (`apps/ec2-scaler` & `infra/ec2/`)
See [`infra/ec2/README.md`](../infra/ec2/README.md) for host AMI hardening:
- `infra/ec2/firewall/docker-user.sh` — `iptables` `DOCKER-USER` rules blocking container egress to AWS IMDS (`169.254.169.254`) and RFC1918 control-plane subnets.
- `infra/ec2/scripts/setup-xfs-pquota.sh` — XFS project quotas for per-container disk caps.
- `infra/ec2/iam-instance-profile.json` — zero-permission instance profile (`umbra-ci-runner-no-permissions`).
- `infra/ec2/systemd/` & `infra/ec2/launchd/` — service units for Linux persistent/ephemeral runners and macOS runners.

### Rotating `ENCRYPTION_KEYS` (Zero Downtime)
1. Generate a new 32-byte key: `openssl rand -base64 32`.
2. Append it with a higher integer version while keeping older versions: `ENCRYPTION_KEYS=1:<old>,2:<new>`.
3. Restart `apps/server`, `apps/runner-gateway`, and `apps/worker` — new writes encrypt with version `2` while reads continue decrypting version `1`.
4. Rotate stored secrets (and webhook signing secrets) via API/UI, verify `SELECT count(*) FROM secrets WHERE kek_version = 1` (and `notification_channels`) is `0`, then remove version `1`.

### Running Tests
```bash
bun run typecheck                 # Type-check all 15 workspace packages
bun run lint --deny-warnings      # Strict oxlint (0 warnings policy)
bun run test                      # Unit tests (DB tests skip unless TEST_DATABASE_URL is set)
cd agent && go test -race ./...   # Go runner race-detector test suite

# Full PostgreSQL + Redis integration tests (use a disposable DB!)
TEST_DATABASE_URL=postgres://... TEST_REDIS_URL=redis://... bun run test
```

# Security Model & Threat Boundaries

Umbra is designed to execute untrusted CI workloads in a multi-tenant environment with defense-in-depth across authentication, database isolation, container sandboxing, secret handling, and network egress.

---

## 1. Three Separate Authentication Planes

1. **Control Plane (`apps/server`)**: Better Auth cookie sessions backed by PostgreSQL + Redis, enforcing active organization membership and granular RBAC (`orgPermission` macro in `apps/server/src/plugins/access.ts`).
2. **Runner Gateway (`apps/runner-gateway`)**: Separate HTTP server and bearer token plane (`umbra_run_*`), stored hashed (SHA-256) in `runners.token_hash`. Registration uses single-use, time-bounded `umbra_reg_*` tokens.
3. **Platform Admin (`/v1/admin/*`)**: Gated by `platformAdmin: true` (`user.role === 'admin'`), isolated from organization owner/admin roles.

---

## 2. Multi-Tenant Database Isolation

- Every tenant-owned table includes a non-null `organization_id` column.
- Composite foreign keys (`(organization_id, id)`) on `projects`, `pipelines`, `jobs`, `job_dependencies`, `job_attempts`, `artifacts`, `workspace_caches`, `secrets`, and `notification_channels` make cross-tenant references impossible at the PostgreSQL constraint layer.
- Organization switching in `apps/web` (`resetTenantState` in `app-shell.tsx`) purges all cached TanStack Query tenant entries and redirects away from tenant-specific detail routes.

---

## 3. Untrusted Pull Request Isolation

Fork pull requests (`head.repo.id !== repository.id`) are classified as `trust = 'untrusted'`:

- **Zero Secrets**: `loadJobPayload` never decrypts or sends project secrets to untrusted jobs.
- **Runner Isolation**: Untrusted jobs can only be claimed by runners eligible for untrusted work (isolated tiers / one-shot runners per [`archive/SPEC.md`](archive/SPEC.md)).
- **Concurrency Auto-Cancel Isolation**: Untrusted PRs are force-namespaced as `untrusted:pr-<number>:<group>` and filtered by `trust = 'untrusted'`, so a fork PR cannot cancel `main` deploys or another PR.
- **Cache Poisoning Protection**:
  - **BuildKit Registry Cache** (`libs/storage/src/registry.ts`): RS256 JWT grants pull-only on default branch and push-only on the PR's own repository scope.
  - **Workspace Cache** (`libs/ci/src/caches.ts`): Untrusted PRs read `[pr:<number>, branch:<defaultBranch>]` (read-only fallback) and write **only** to `pr:<number>`.

---

## 4. Runner & Container Sandbox Boundaries (`agent/`)

### Isolation Tiers (`agent/internal/discovery/`)
- `dind-vm`: Dedicated ephemeral VM (e.g. AWS EC2 one-shot instance) with DinD.
- `dind-sysbox`: Unprivileged DinD via `sysbox-runc`.
- `dind-rootless`: Host verified running rootless Docker (unprivileged user namespace).

### Per-Job Sandbox Controls (`agent/internal/dind/`)
- **Unprivileged Step & Service Containers**: Always created with `Privileged: false` and bounded `NanoCPUs`, `Memory`, and `PidsLimit`.
- **Certificate Separation**: DinD CA keys remain in `certs-ca` (mounted only in the DinD container); step containers receive only read-only `certs-client`. Service containers receive zero mounts (no `/workspace`, no `/certs`, no host paths).
- **No Persisted Clone Credentials**: Short-lived GitHub installation clone tokens are passed only to the ephemeral `clone` container via `http.extraHeader` and never stored in `.git/config`.
- **Env & Workdir Hardening**: User `env:` cannot override `UMBRA_*` or `DOCKER_*` (validated in both YAML parser and Go DinD engine); `workdir:` is confined inside `/workspace`.
- **Tar-Slip & Symlink Defenses**: Both `downloadInputArtifacts` (`SafeInputArtifactPath`) and `restoreCaches` (`SanitizeArchiveEntryPath` + `SanitizeSymlinkTarget`) strip device nodes/FIFOs and reject absolute paths, `..` traversal, `.git/**`, and symlinks resolving outside `/workspace` before `CopyToContainer`.
- **Log Secret Masking**: `agent/internal/masker` uses a streaming Aho-Corasick / rolling buffer masker to redact all job secrets and tokens across arbitrary chunk boundaries before logs leave the runner.
- **Ed25519 Agent Self-Update**: `agent/internal/updater` verifies binary updates against a pinned Ed25519 public key before replacing the agent binary.

---

## 5. Cryptography, SSRF & XSS Defenses

- **Envelope Encryption (`libs/ci/src/secrets.ts`)**: Project secrets and outbound webhook signing secrets use AES-256-GCM with a unique random 256-bit DEK and 96-bit IV per value, wrapped by versioned KEKs from `ENCRYPTION_KEYS` and bound to AAD (`organizationId + projectId + key`). Supports zero-downtime key rotation by adding a higher version key.
- **GitHub Webhook Integrity**: Verified with `crypto.timingSafeEqual` over raw bytes (`X-Hub-Signature-256`) and replay-protected by `(delivery_id, body_hash)` in `webhook_deliveries`.
- **Outbound Notification SSRF Protection (`libs/ci/src/notifications.ts`)**: Requires `https://` by default, blocks credentials in URLs, rejects localhost/private/link-local/IMDS hostnames and IPs (IPv4, IPv6, and IPv4-mapped IPv6), resolves DNS once via `dns.lookup(..., { all: true })` and pins the validated IP directly on the outbound TCP/TLS socket (`node:http`/`node:https` with preserved `Host` header, TLS SNI `servername`, and `tls.checkServerIdentity` against the original hostname) to eliminate DNS-rebinding TOCTOU windows, and blocks all HTTP 3xx redirects (overridable in local dev via `ALLOW_PRIVATE_WEBHOOK_URLS=true`).
- **XSS-Safe Terminal Logs (`apps/web/src/lib/ansi.ts`)**: ANSI SGR escape sequences are parsed into structured React text spans—never `dangerouslySetInnerHTML`.
- **Audit Scrubbing (`libs/ci/src/audit.ts`)**: `scrubAuditMetadata` strips any keys matching secret/token/password/authorization/value patterns before inserting into `audit_logs`.
- **API & Webhook Rate Limiting (`apps/server/src/plugins/rate-limit.ts`)**: Atomic Redis sorted-set sliding-window limiter mounted after `clientIp()` (so spoofed `X-Forwarded-For`/`X-Client-IP` headers cannot bypass quotas) and `createCorsPlugin` (preserving CORS headers on `429` responses). Enforces separate per-IP buckets for auth mutations (`/v1/auth/*`), high-cost triggers/reruns/test pings, general `/v1/*` writes, `/v1/*` reads, and `POST /webhooks/github`, emits standard `X-RateLimit-*` / `Retry-After` headers, exempts `/healthz` / `/metrics` / `OPTIONS`, and fails open on transient Redis errors.

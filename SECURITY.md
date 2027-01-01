# Security Policy

## Supported Versions

Security fixes are applied to the latest `main` branch and active releases.

| Version | Supported |
| :--- | :---: |
| `main` (latest) | Yes |
| Older snapshots | No |

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, pull requests, or discussions.**

Instead, report vulnerabilities privately using either of the following channels:

1. **GitHub Private Vulnerability Reporting**: Use the **"Report a vulnerability"** button in the repository's **Security** tab (preferred).
2. **Email**: Send details to **Thang Nguyen** at `nguyenthang1597@gmail.com` with the subject prefix `[SECURITY] Umbra: <short summary>`.

### What to Include
- Affected component (`apps/server`, `apps/runner-gateway`, `apps/worker`, `apps/ec2-scaler`, `apps/web`, `agent/`, or `libs/*`) and commit SHA/version.
- Clear reproduction steps or a minimal proof of concept.
- Assessment of potential impact (e.g., cross-tenant access, secret disclosure, container breakout, SSRF, auth bypass).

---

## Response Timeline

- **Acknowledgement**: Within **72 hours** of receiving a report.
- **Triage & Severity Assessment**: Within **7 days**.
- **Coordinated Disclosure**: We ask for a reasonable remediation window (typically up to **90 days**, or sooner once a fix is released) before public disclosure.

---

## Scope

For a full overview of Umbra's security boundaries and threat model, see [`docs/security.md`](docs/security.md).

### In Scope
- Multi-tenant isolation bypasses across organizations or projects.
- Authentication, session, RBAC, or runner-token (`umbra_run_*` / `umbra_reg_*`) bypasses.
- Secret exposure (encrypted project secrets, GitHub clone tokens, BuildKit tokens, webhook signing secrets, or log masking leaks).
- Untrusted pull request isolation bypasses (accessing secrets, poisoning default-branch caches, or canceling trusted pipelines).
- Container sandbox / DinD boundary escapes, tar-slip or symlink traversal in artifact/cache extraction, or Ed25519 self-update verification bypasses.
- SSRF in outbound notifications, XSS in log/dashboard rendering, or webhook HMAC verification flaws.

### Out of Scope
- Vulnerabilities that only exist when insecure development overrides are explicitly enabled (e.g., `ALLOW_PRIVATE_WEBHOOK_URLS=true`, default dev credentials in `infra/docker/compose.dev.yaml`, or running `ci-agent` with non-isolated host Docker configurations).
- Denial-of-service findings requiring volumetric flooding without a targeted application amplification bug.
- Social engineering or physical access attacks.

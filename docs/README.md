# Umbra Documentation

Welcome to the Umbra CI engineering documentation.

## Guides

| Document | Audience | Summary |
| :--- | :--- | :--- |
| [Architecture](architecture.md) | All engineers | System topology, core invariants, monorepo map, and DinD execution lifecycle |
| [Data Model, RBAC & API](data-model-and-api.md) | Backend / Frontend | PostgreSQL schema, job state machine, RBAC matrix, REST API, and Connect RPCs |
| [Pipeline Reference](pipeline-reference.md) | CI users | Complete `.umbra/pipeline.yml` syntax (`on:`, `concurrency:`, `cache:`, `services:`, `when:`, artifacts) |
| [Security Model](security.md) | Security / Infra | Auth planes, multi-tenancy, untrusted PR isolation, DinD sandboxing, cryptography, and SSRF defenses |
| [Security Policy](../SECURITY.md) | External / Reporters | Private vulnerability disclosure channels, response SLA, and security scope |
| [Operations & Deployment](operations.md) | DevOps / Developers | Local setup, env vars, production Compose stack, Prometheus/Grafana, and key rotation runbooks |
| [EC2 Host Hardening](../infra/ec2/README.md) | Infra | Pre-baked EC2 runner AMI checklist, `DOCKER-USER` firewall, XFS quotas, systemd & launchd units |
| [Technical Debt & Roadmap](technical-debt.md) | Maintainers | Prioritized P1–P3 technical debt inventory and planned v2 product capabilities |

## Historical Archive

Completed initial build specifications and phase checklists live under `docs/archive/`:
- [archive/SPEC.md](archive/SPEC.md) — Original v2 system implementation blueprint
- [archive/Tasks.md](archive/Tasks.md) — Completed Phases 1–6 and known-issues checklist

# Pipeline File Reference (`.umbra/pipeline.yml`)

Every repository defines its CI pipeline in `.umbra/pipeline.yml` at the repository root. The schema is strictly validated (`zod` strict objects) in [`libs/ci/src/pipeline-file.ts`](../libs/ci/src/pipeline-file.ts).

---

## 1. File Limits

| Limit | Value |
| :--- | :--- |
| Raw file size | `<= 256 KB` |
| Expanded JSON spec size (protects against YAML alias bombs) | `<= 1 MB` |
| Jobs per pipeline | `1..100` |
| Steps per job | `1..100` |
| Env entries per job/step/service | `<= 64` (values `<= 4096` chars) |
| Services per job | `<= 5` |
| Cache entries per job | `<= 5` (`<= 20` paths, `<= 10` `restore_keys`) |
| Artifact path patterns per job | `<= 100` |
| Job timeout | `1..1440` minutes (clamped by org `max_job_timeout_seconds`) |

---

## 2. Top-Level Keys

### `version` (required)
Must be `1`.

### `on` (optional)
Controls which GitHub webhook events trigger a pipeline. If omitted, all `push` and `pull_request` events trigger. **Manual dashboard triggers always bypass `on:` filters.**

```yaml
on:
  push:
    branches: ["main", "release/*"]      # include globs (*, **, ?)
    branches_ignore: ["wip/*"]           # exclude globs
    tags: ["v*"]                         # tag include globs
    tags_ignore: ["*-rc*"]               # tag exclude globs
    paths: ["apps/**", "libs/**"]        # run if ANY changed file matches
    paths_ignore: ["docs/**", "*.md"]    # skip only if ALL changed files match
  pull_request:
    branches: ["main"]                   # matches PR target (base) branch
    branches_ignore: ["gh-pages"]
    paths: ["apps/**"]
    paths_ignore: ["docs/**"]
```

- If `on:` specifies only `push:` (without `pull_request:`), pull requests are ignored (and vice versa).
- If `on.push:` specifies only `branches`, tag pushes are ignored; if only `tags`, branch pushes are ignored.
- Path filters on `pull_request` lazily query GitHub's PR files API (up to 300 files) and fail open if unavailable.

### `concurrency` (optional)
Automatically cancels older `PENDING` or `RUNNING` pipelines in the same group when a new commit is pushed:

```yaml
concurrency:
  group: "ci-${{ branch }}"     # supports ${{ ref }}, ${{ branch }}, ${{ pr }}, ${{ trigger }}
  cancel_in_progress: true       # default: false
```

- If `group` is omitted, defaults to `pr-<number>` (PRs) or `ref-<ref>` (push/manual).
- **Trust isolation**: Untrusted fork PRs are automatically namespaced as `untrusted:pr-<number>:<group>` and can only cancel earlier runs of *their own* PR.

---

## 3. Job Definition (`jobs.<name>`)

Job names must match `^[A-Za-z0-9][\w-]{0,63}$`.

| Field | Type | Description |
| :--- | :--- | :--- |
| `needs` | `string[]` | Upstream jobs in this pipeline that must succeed first. Cycles are rejected. |
| `runs_on` | `string[]` | Required runner label tags (e.g. `["os:linux", "arch:amd64", "gpu"]`). |
| `timeout_minutes` | `number` | Per-job timeout in minutes (capped by org limit). |
| `secrets` | `string[]` | Names of project secrets to inject (`^[A-Z_][A-Z0-9_]{0,127}$`). Omitted on untrusted fork PRs. |
| `env` | `Record<string, string>` | Non-secret job-level env vars merged into every step (step `env` overrides job `env`). Cannot use `UMBRA_*` or `DOCKER_*`. |
| `workdir` | `string` | Relative workspace subdirectory (no leading `/` or `..`), overridable per step. |
| `cache` | `CacheSpec[]` | Workspace caches restored before services/steps and saved on job success. |
| `download_artifacts` | `boolean \| string[]` | Controls upstream `needs:` artifact download into `/workspace`. Defaults to `true` (all direct `needs:` parents). Array values must be a subset of `needs`. |
| `services` | `Record<string, ServiceSpec>` | Unprivileged sidecar containers attached to the job's private bridge network under DNS alias `<serviceName>`. |
| `steps` | `StepSpec[]` | Ordered list of step containers (at least 1). |
| `artifacts` | `{ paths: string[] }` | Workspace-relative glob patterns uploaded to S3 on job success. |

### `cache` Entry Schema
```yaml
cache:
  - key: bun-${{ os }}-${{ arch }}-${{ hashFiles('bun.lock', '**/package.json') }}
    restore_keys:
      - bun-${{ os }}-${{ arch }}-
    paths:
      - node_modules
      - .bun-cache
```
- Supported key interpolations: `${{ os }}`, `${{ arch }}`, `${{ branch }}`, `${{ hashFiles('glob1', ...) }}`.
- Exact hits skip re-uploading during `cache-save`. Cache restore/save is best-effort and never fails a passing build.

### `services` Entry Schema
```yaml
services:
  postgres:
    image: postgres:18-alpine
    env:
      POSTGRES_PASSWORD: test
      POSTGRES_DB: app_test
    command: ["postgres", "-c", "fsync=off"]   # optional
    ports: [5432]                              # optional TCP readiness wait (up to 45s)
```
- Service names must match `^[a-z0-9][a-z0-9-]{0,62}$` and cannot be `localhost`, `docker`, `dind`, or `dind-*`.
- Services never receive job secrets, host mounts, or Docker certs.

### `steps` Entry Schema
```yaml
steps:
  - name: test
    image: oven/bun:1.3
    workdir: apps/server          # optional; overrides job.workdir
    env:
      NODE_ENV: test              # optional; overrides job.env
    when: on_success              # "on_success" (default) | "on_failure" | "always"
    run: bun test
```

### Built-In Environment Variables (Injected Into Every Step)

| Variable | Value |
| :--- | :--- |
| `CI` / `UMBRA` | `"true"` |
| `UMBRA_JOB_ID`, `UMBRA_PIPELINE_ID` | Current job & pipeline UUIDs |
| `UMBRA_COMMIT_SHA`, `UMBRA_REF` | Checked-out commit OID and Git ref |
| `DOCKER_HOST`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH` | Isolated DinD mTLS endpoint (`tcp://dind-<short>:2376`) |
| `UMBRA_CACHE_REGISTRY`, `UMBRA_CACHE_FROM`, `UMBRA_CACHE_TO` | BuildKit registry cache refs (when `REGISTRY_URL` is configured) |

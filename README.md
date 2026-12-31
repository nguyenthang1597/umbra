# Umbra

Multi-tenant distributed CI platform, built as a Bun workspaces monorepo. The
design and phased plan are in [`SPEC.md`](SPEC.md), and progress is tracked in
[`Tasks.md`](Tasks.md).

## Layout

```
apps/
  server/     Elysia HTTP API                    (@umbra/server)
  worker/     Email jobs, sweeper, status reports (@umbra/worker)
  web/        Dashboard, still the starter template
libs/
  auth/       Organization RBAC statements and roles             (@libs/auth)
  ci/         Pipeline parsing, claims, leases, secret encryption (@libs/ci)
  database/   Drizzle client, column helpers, migrations config  (@libs/database)
  events/     Job contracts shared by server and worker          (@libs/events)
  github/     GitHub App client and webhook verification         (@libs/github)
  logger/     Pino logger with PII redaction                     (@libs/logger)
  queue/      BullMQ queue and worker wrappers                   (@libs/queue)
infra/        Local development services
```

## Getting Started

```bash
bun install
docker compose -f infra/docker/compose.dev.yaml up -d
```

Copy `.env.example` to `.env` in the repository root and fill it in.
`DATABASE_URL`, `SECRETS`, and `ENCRYPTION_KEYS` are required by the server, and
`DATABASE_URL` by the worker.

### GitHub App

Projects and pipelines need a [GitHub App](https://docs.github.com/en/apps/creating-github-apps).
Configure it with:

- **Repository permissions:** Contents read, Checks write, Pull requests read
- **Organization permissions:** Members read (to confirm who may link it)
- **Events:** Push, Pull request
- **Webhook URL:** `<public server URL>/webhooks/github`, content type JSON
- **Callback URL:** `<BETTER_AUTH_URL>/v1/github/callback`
- **Request user authorization (OAuth) during installation:** enabled

Then set the six `GITHUB_*` variables. `GITHUB_API_URL` and `GITHUB_URL` can
point at GitHub Enterprise Server.

For local testing, you can automate registration and webhook forwarding via
GitHub's App Manifest flow and `smee.io`:

```bash
bun run github:setup      # allocates a smee.io channel, registers the app, writes .env
bun run github:webhooks   # forwards GitHub webhooks from smee.io to localhost:3000
```

## Development

| Command               | Description                         |
| --------------------- | ----------------------------------- |
| `bun run dev`         | Run every app in watch mode         |
| `bun run test`        | Run the tests                       |
| `bun run typecheck`   | Type-check every workspace          |
| `bun run lint`        | Lint the whole repository           |
| `bun run db:generate` | Generate migrations from the schema |
| `bun run db:migrate`  | Apply migrations                    |

The server listens on http://localhost:3000 by default.

Database tests are skipped unless `TEST_DATABASE_URL` points to a PostgreSQL 18
database. They apply migrations to it and sweep every job in it, so use a
disposable one. The API tests also need a disposable `TEST_REDIS_URL`.

The `dev` and `db:*` scripts load the root `.env`. The `start` script in each app
does not, so provide environment variables from the host there.

## Adding dependencies

Add them to the package that imports them, for example
`bun add <package> --cwd apps/server`. Versions used by several packages live in
the `catalog` in the root `package.json`.

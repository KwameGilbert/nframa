# Nframa Backend API

The API behind Nframa, a fixed-route ride platform: riders book seats on drivers' commutes along set corridors. It
serves the rider and driver apps and the admin system.

Express 5 + TypeScript (ESM) + Knex/PostgreSQL + Zod, with Socket.IO for live events. Architecture notes and
conventions are in [CLAUDE.md](CLAUDE.md) and `.claude/rules/`.

## Prerequisites

- **Node 24** (CI and the Docker image use 24)
- **pnpm 11** (`devEngines` in `package.json` enforces it)
- **PostgreSQL 17**: local, or `docker compose up -d`

## Quick start

```bash
pnpm install
docker compose up -d        # Postgres on localhost:5432 (nframa / nframa / nframa)
cp .env.example .env        # then fill in the database and secrets
pnpm migrate                # pnpm dev never migrates by itself
pnpm seed                   # bootstrap super admin + default settings
pnpm dev                    # http://localhost:3000, API docs at /docs
```

## Commands

| Command                                  | What it does                                                               |
| ---------------------------------------- | -------------------------------------------------------------------------- |
| `pnpm dev`                               | Watch mode (tsx)                                                           |
| `pnpm build` / `pnpm start`              | Compile to `dist/` / run the compiled server (Sentry preloaded)            |
| `pnpm lint` / `pnpm lint:fix`            | ESLint                                                                     |
| `pnpm format` / `pnpm format:check`      | Prettier (applied migrations are excluded)                                 |
| `pnpm typecheck`                         | `tsc` for `src/` and `tests/`                                              |
| `pnpm test` / `pnpm test <text>`         | Vitest against a real database (`.env.test`); a filter runs matching files |
| `pnpm migrate` / `pnpm migrate:rollback` | Run pending migrations / undo the last batch                               |
| `pnpm migrate:make <name>` / `pnpm seed` | New migration / run seeds                                                  |

## API docs

OpenAPI is generated from the Zod schemas: Swagger UI at `/docs`, the raw spec at `/openapi.json`.

## Docker

The image runs the compiled server as an unprivileged user, with a healthcheck on `/health`. It runs
pending migrations before the server starts, and doesn't start if one fails. The separate `migrate` target is for running
migrations or the seed by hand:

```bash
# Run the server (migrates first)
docker build -t nframa-api .
docker run -d --env-file .env -p 3000:3000 nframa-api

# Seed, first time only
docker build --target migrate -t nframa-api-migrate .
docker run --rm --env-file .env nframa-api-migrate pnpm seed
```

The env file uses the same `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_PASSWORD` / `DB_NAME` (and `DB_SSL=true` for a
hosted database) as local development. See `.env.example` for everything else.

### Background jobs

The server also runs the background jobs (`src/crons`): checking payments and withdrawals whose result never arrived,
releasing earnings, expiring requests and so on. To run them in a container of their own, set `RUN_CRONS=false` on the
server and start the same image with:

```bash
docker run -d --no-healthcheck --stop-timeout 20 --env-file .env nframa-api \
  node --import ./dist/instrument.js dist/cron.js
```

It serves no `/health`, hence `--no-healthcheck`; `--stop-timeout` lets a payment check that is under way finish.

`pnpm cron <name>` runs one job once, such as `pnpm cron checkOlderPayments`.

## CI

Every push to `main` and every pull request runs [.github/workflows/ci.yml](.github/workflows/ci.yml):

- **Lint, format and typecheck**
- **Migrations and tests**: every migration up, all the way down and up again on a fresh Postgres 17, then the seed
  and the full test suite with coverage (providers are mocked, nothing is sent). Coverage totals appear in the run's
  summary; no threshold fails the build. Locally: `pnpm test:coverage`
- **Docker image boots**: builds both images, scans the server image with Trivy (fails on fixable high or critical
  vulnerabilities), starts the server on an empty database (it migrates itself), waits for its healthcheck, seeds, checks `/health`
  reports the commit, and signs in as the seeded admin
- **Dependency and secret scan**: `pnpm audit` on production dependencies and gitleaks over the whole history
- **Dependency review** (pull requests): refuses new dependencies with high or critical vulnerabilities
- **Publish image** (pushes to `main`, after everything above passes): pushes `ghcr.io/kwamegilbert/nframa-api` and
  `ghcr.io/kwamegilbert/nframa-api-migrate`, each tagged with the full commit sha and `latest`. Deploy a sha tag;
  roll back by deploying an earlier one, after undoing any migration it doesn't know (`pnpm migrate:rollback`), or it
  refuses to start

[CodeQL](.github/workflows/codeql.yml) scans the code on every push, pull request and weekly; Dependabot opens weekly
update pull requests for npm packages, Actions and the Docker base image, and
[patch and minor updates merge themselves](.github/workflows/dependabot-auto-merge.yml) once the checks pass. The
pre-commit hook only runs `pnpm build`, so run the affected tests before pushing.

## Monitoring

- `GET /health` answers 200 with the running commit (`data.version`) when the server and its database are up, and
  503 when the database doesn't answer. Point an uptime monitor (UptimeRobot, Better Stack) at it.
- Set `SENTRY_DSN` to report crashes and 500 errors to Sentry, tagged with the commit. Without it nothing is sent.

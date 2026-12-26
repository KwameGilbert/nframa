---
paths:
  - "src/cron.ts"
  - "src/crons/**"
  - "src/config/constants/schedules.ts"
  - "src/utils/runEach.ts"
  - "tests/crons*"
---

# Background jobs

- **Adding one:** put its schedule in `CRON_SCHEDULES` (UTC, with the reason), write `src/crons/<name>.cron.ts` with `defineCron` (name, schedule, the function it calls; the work itself lives in a model, service or controller), and add it to `CRON_JOBS` in `src/crons/index.ts`. Return counts: a run that did something is logged at `info`, one that found nothing at `debug`.
- **Where they run:** inside the API (`runCronJobsUntilStopped` in `src/index.ts`), so nothing extra has to be deployed. With `RUN_CRONS=false` on the API they run in their own container from the same image: `node --import ./dist/instrument.js dist/cron.js` (with `--no-healthcheck`: it serves no `/health`). There, live socket events aren't sent (`emitToUser` has no server); pushes, emails and the inbox still are. `pnpm cron <name>` runs one job once: it uses whatever database the env file points at.
- **One at a time:** `runCronWithLock` holds a Postgres advisory lock in an open transaction, on a connection outside the knex pool. In a transaction because Neon's pooled connections drop a session lock. A run that finds it taken is skipped. A failure is logged and sent to Sentry, never thrown.
- **Many items:** go through `runEach` (a few at a time, one failure doesn't stop the rest). On SIGTERM it starts no new item; the process waits up to `CRON_STOP_TIMEOUT_MS` for the ones under way, then for emails, notifications and the activity log.
- **Every job must be safe to run twice**, and next to a request doing the same thing.
- **Tests** never run a money job whole, which would settle other files' payments: pass `{ userId }`.

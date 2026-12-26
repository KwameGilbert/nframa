import type { Knex } from "knex";
import pg from "pg";
import { constants } from "../config/constants/index.js";
import { createLogger } from "../config/logger.js";
import { captureError } from "../config/sentry.js";
import knexConfig from "../database/knexConfig.js";

const logger = createLogger("cron");

export interface CronJob {
  // Used in the logs, for its lock, in the activity log and by `pnpm cron <name>`.
  name: string;
  // From CRON_SCHEDULES.
  schedule: string;
  // Whatever it returns is logged, so return counts rather than rows.
  run: () => Promise<Record<string, number> | void>;
}

export type CronOutcome = "finished" | "skipped" | "failed";

export function defineCron(job: CronJob): CronJob {
  return job;
}

// A connection of its own, outside the knex pool, so held locks never use up the connections the jobs themselves need.
async function openLockConnection(job: string): Promise<pg.Client> {
  const { host, port, user, password, database, ssl } = knexConfig[
    process.env.NODE_ENV ?? "development"
  ].connection as Knex.PgConnectionConfig;
  const client = new pg.Client({
    host,
    port,
    user,
    password: password as string | undefined,
    database,
    ssl: ssl as pg.ClientConfig["ssl"],
    connectionTimeoutMillis: constants.schedules.CRON_LOCK_CONNECT_TIMEOUT_MS,
  });
  // It sits idle while the job runs: without a listener, losing it would crash the process.
  client.on("error", (err) => logger.warn({ err, cron: job }, "Lost a cron lock connection"));
  await client.connect();
  return client;
}

// Runs a job unless another run of it is going, here or on another server. The lock is a Postgres advisory lock held in
// an open transaction: Neon's pooled connections only keep one for as long as the transaction, and it goes by itself if
// the process dies. A run that finds it taken is skipped, not queued. Never throws: a failure is logged and reported.
export async function runCronWithLock({ name, run }: CronJob): Promise<CronOutcome> {
  const startedAt = Date.now();
  let lock: pg.Client | undefined;
  try {
    lock = await openLockConnection(name);
    await lock.query("BEGIN");
    // Postgres may otherwise end the idle transaction, and the lock with it, during a long run.
    await lock.query("SET LOCAL idle_in_transaction_session_timeout = 0");
    const { rows } = await lock.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked",
      [`cron:${name}`],
    );
    if (!rows[0]?.locked) {
      logger.info({ cron: name }, "Skipped a cron run: another one is still going");
      return "skipped";
    }

    const result = await run();
    // Most runs find nothing to do: those only show when debugging.
    const didSomething = Object.values(result ?? {}).some((count) => count > 0);
    logger[didSomething ? "info" : "debug"](
      { cron: name, durationMs: Date.now() - startedAt, result },
      `Cron ${name} finished`,
    );
    return "finished";
  } catch (err) {
    logger.error({ err, cron: name, durationMs: Date.now() - startedAt }, `Cron ${name} failed`);
    captureError(err);
    return "failed";
  } finally {
    // Ends the transaction, which frees the lock. If this fails, the lock goes when the connection drops.
    await lock?.query("ROLLBACK").catch(() => undefined);
    await lock?.end().catch(() => undefined);
  }
}

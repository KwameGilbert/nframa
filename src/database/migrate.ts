import { readdir } from "node:fs/promises";
import type { Knex } from "knex";
import { createLogger } from "../config/logger.js";
import db from "./knex.js";

// Runs every pending migration, then exits. The server's start command runs this first (the Dockerfile and
// `pnpm start`), and a failure exits non-zero so the server never starts on a database it doesn't match.
//
// Knex records each migration by file name. `pnpm migrate` runs the .ts sources and this runs the compiled .js, so the
// names are always given as .ts: otherwise Knex would take every applied migration for a missing one and refuse to run.
const directory = new URL("./migrations/", import.meta.url);

const migrationSource: Knex.MigrationSource<string> = {
  getMigrations: async () =>
    (await readdir(directory)).filter((file) => /(?<!\.d)\.(js|ts)$/.test(file)).sort(),
  getMigrationName: (file) => file.replace(/\.js$/, ".ts"),
  getMigration: (file) => import(new URL(file, directory).href) as Promise<Knex.Migration>,
};

const logger = createLogger("app");

try {
  const [, applied] = (await db.migrate.latest({ migrationSource })) as [number, string[]];
  logger.info({ applied }, `Database is up to date (${applied.length} migrations applied)`);
} catch (err) {
  logger.fatal({ err }, "Migrations failed, not starting the server");
  process.exitCode = 1;
} finally {
  await db.destroy();
}

import { createLogger } from "./config/logger.js";
import { exitOnUncaughtErrors } from "./config/processErrors.js";
import { runCronWithLock } from "./crons/defineCron.js";
import { CRON_JOBS, findCronJob } from "./crons/index.js";
import { finishBackgroundWork, runCronJobsUntilStopped } from "./crons/scheduler.js";
import { stopStartingItems } from "./utils/runEach.js";

// The background jobs on their own, outside the API:
//   pnpm cron           every job on its schedule, until stopped (then set RUN_CRONS=false on the API)
//   pnpm cron <name>    that one job once, now
// In the server image: node --import ./dist/instrument.js dist/cron.js [name]

const logger = createLogger("cron");

exitOnUncaughtErrors();

async function runOnce(name: string): Promise<number> {
  const job = findCronJob(name);
  if (!job) {
    logger.error({ jobs: CRON_JOBS.map((each) => each.name) }, `No cron job is called ${name}`);
    return 1;
  }
  process.on("SIGTERM", stopStartingItems);
  process.on("SIGINT", stopStartingItems);
  const outcome = await runCronWithLock(job);
  logger.info(`Cron ${name}: ${outcome}`);
  await finishBackgroundWork();
  return outcome === "finished" ? 0 : 1;
}

const name = process.argv[2];
if (name) {
  process.exit(await runOnce(name));
} else {
  runCronJobsUntilStopped();
}

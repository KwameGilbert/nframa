import cron, { type ScheduledTask } from "node-cron";
import { constants } from "../config/constants/index.js";
import { createLogger } from "../config/logger.js";
import { flushSentry } from "../config/sentry.js";
import { flushActivityLogs } from "../services/activityLog.service.js";
import { flushEmails } from "../services/email.service.js";
import { flushNotifications } from "../services/notification.service.js";
import { stopStartingItems } from "../utils/runEach.js";
import { runCronWithLock } from "./defineCron.js";
import { CRON_JOBS } from "./index.js";

const logger = createLogger("cron");

const runsInProgress = new Set<Promise<unknown>>();

// Puts every job on its schedule. noOverlap keeps a job from starting here while its last run is going; the lock does the
// same across servers.
function startCronJobs(): ScheduledTask[] {
  const tasks = CRON_JOBS.map((job) =>
    cron.schedule(
      job.schedule,
      () => {
        const run = runCronWithLock(job).finally(() => runsInProgress.delete(run));
        runsInProgress.add(run);
        return run;
      },
      { name: job.name, timezone: "UTC", noOverlap: true },
    ),
  );
  logger.info({ jobs: CRON_JOBS.map(({ name }) => name) }, "Cron jobs scheduled");
  return tasks;
}

// What jobs leave running behind them: emails, notifications and the audit trail.
export async function finishBackgroundWork(): Promise<void> {
  await Promise.all([flushEmails(), flushNotifications(), flushActivityLogs(), flushSentry()]);
}

// Starts the jobs, and lets the ones under way finish before the process stops (docker stop, a new deploy, Ctrl+C).
export function runCronJobsUntilStopped(): void {
  const tasks = startCronJobs();
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    logger.info({ runsInProgress: runsInProgress.size }, "Stopping the cron jobs");
    setTimeout(() => process.exit(0), constants.schedules.CRON_STOP_TIMEOUT_MS);
    stopStartingItems();
    await Promise.allSettled(tasks.map((task) => task.stop()));
    await Promise.allSettled([...runsInProgress]);
    await finishBackgroundWork().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

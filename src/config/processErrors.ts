import { createLogger } from "./logger.js";
import { captureError, flushSentry } from "./sentry.js";

const logger = createLogger("process");

// An error nothing caught leaves the process in an unknown state: report it to Sentry (when configured) and exit.
export function exitOnUncaughtErrors(): void {
  const exit = (message: string) => (err: unknown) => {
    logger.fatal({ err }, message);
    captureError(err);
    void flushSentry().finally(() => process.exit(1));
  };
  process.on("uncaughtException", exit("Uncaught exception"));
  process.on("unhandledRejection", exit("Unhandled rejection"));
}

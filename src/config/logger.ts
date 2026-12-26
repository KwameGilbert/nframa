import { createRequire } from "node:module";
import pino from "pino";

const isDevelopment = process.env.NODE_ENV !== "production";
const level = process.env.LOG_LEVEL ?? (isDevelopment ? "debug" : "info");

// pino-pretty is a dev dependency: the production image doesn't ship it, so fall back to plain stdout
// whenever it can't be resolved, whatever NODE_ENV says (a deploy platform may set it to something else).
const canPrettyPrint =
  isDevelopment &&
  (() => {
    try {
      createRequire(import.meta.url).resolve("pino-pretty");
      return true;
    } catch {
      return false;
    }
  })();

const targets: pino.TransportTargetOptions[] = [
  {
    target: canPrettyPrint ? "pino-pretty" : "pino/file",
    level,
    options: canPrettyPrint
      ? {
          colorize: true,
          translateTime: "SYS:standard",
          ignore: "pid,hostname,req,res,responseTime,requestBody,responseBody,type",
        }
      : { destination: 1 },
  },
  {
    target: "pino-roll",
    level,
    options: {
      file: "logs/app/app.log",
      frequency: "daily",
      dateFormat: "yyyy-MM-dd",
      size: "10m",
      mkdir: true,
    },
  },
  {
    target: "pino-roll",
    level: "error",
    options: {
      file: "logs/error/error.log",
      frequency: "daily",
      dateFormat: "yyyy-MM-dd",
      size: "10m",
      mkdir: true,
    },
  },
];

export const logger = pino(
  { level, timestamp: pino.stdTimeFunctions.isoTime },
  pino.transport({ targets }),
);

export type LogType = "http" | "error" | "socket" | "process" | "app" | "cron";

export function createLogger(type: LogType) {
  return logger.child({ type });
}

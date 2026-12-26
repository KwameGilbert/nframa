import type { Request, Response } from "express";
import { constants } from "../config/constants/index.js";
import db from "../database/knex.js";
import { AppError } from "../utils/AppError.js";
import { sendSuccess } from "../utils/response.js";

// The commit the image was built from (Dockerfile GIT_SHA build arg); "dev" outside an image.
const version = process.env.GIT_SHA || "dev";

export async function getHealth(_req: Request, res: Response) {
  try {
    await db.raw("select 1").timeout(constants.health.DB_CHECK_TIMEOUT_MS, { cancel: true });
  } catch {
    throw AppError.serviceUnavailable("Database is unreachable");
  }
  sendSuccess(res, "Service is healthy", { status: "ok", database: "ok", version });
}

export function getRoot(_req: Request, res: Response) {
  sendSuccess(res, "Welcome to the Nframa API", {
    status: "ok",
    env: process.env.NODE_ENV,
    timestamp: new Date().toISOString(),
  });
}

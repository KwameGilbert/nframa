import { Router } from "express";
import { getHealth, getRoot } from "../controllers/health.controller.js";
import { healthIpLimit } from "../middlewares/rateLimit.js";

export const healthRouter = Router();

healthRouter.get("/health", healthIpLimit, getHealth);
healthRouter.get("/", getRoot);

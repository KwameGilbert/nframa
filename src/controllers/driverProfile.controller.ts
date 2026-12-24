import type { Request, Response } from "express";
import { driverProfileModel } from "../models/driverProfile.model.js";
import { logActivity } from "../services/activityLog.service.js";
import { AppError } from "../utils/AppError.js";
import { sendCreated, sendSuccess } from "../utils/response.js";
import { declinePendingRequests } from "./trip.controller.js";
import type {
  CreateDriverProfileInput,
  UpdateDriverProfileInput,
} from "../schemas/driverProfile.schema.js";

const DRIVER_ACTIVITY = { module: "drivers", targetType: "driver" } as const;

export async function listDrivers(_req: Request, res: Response) {
  const drivers = await driverProfileModel.findAllDriversWithRelations();

  sendSuccess(res, "Drivers retrieved successfully", drivers);
}

export async function createDriverProfile(req: Request, res: Response) {
  const input = req.validated.body as CreateDriverProfileInput;

  const profile = await driverProfileModel.createProfile(input);

  sendCreated(res, "Driver profile created successfully", profile);

  logActivity(req, {
    ...DRIVER_ACTIVITY,
    action: "driver.create",
    description: "Created a driver profile",
    targetId: input.userId,
    after: profile,
  });
}

export async function getDriverProfile(req: Request, res: Response) {
  const { userId } = req.validated.params as { userId: string };

  const result = await driverProfileModel.findByIdWithRelations(userId);

  if (!result) {
    throw AppError.notFound(`Driver profile not found for user: ${userId}`);
  }

  sendSuccess(res, "Driver profile retrieved successfully", result);

  if (req.auth?.id !== userId) {
    logActivity(req, {
      ...DRIVER_ACTIVITY,
      action: "driver.view",
      description: "Viewed a driver profile",
      targetId: userId,
    });
  }
}

export async function getDriverByCode(req: Request, res: Response) {
  const { code } = req.validated.params as { code: string };

  const result = await driverProfileModel.findByCode(code);

  if (!result) {
    throw AppError.notFound(`Driver not found with code: ${code}`);
  }

  sendSuccess(res, "Driver profile retrieved successfully", result);

  logActivity(req, {
    ...DRIVER_ACTIVITY,
    action: "driver.view",
    description: "Looked up a driver by code",
    targetId: result.driver.userId,
  });
}

export async function getDriverByPhone(req: Request, res: Response) {
  const { phoneCountryCode, phoneNumber } = req.validated.params as {
    phoneCountryCode: string;
    phoneNumber: string;
  };

  const result = await driverProfileModel.findByPhone(phoneCountryCode, phoneNumber);

  if (!result) {
    throw AppError.notFound(`Driver not found with phone: ${phoneCountryCode}${phoneNumber}`);
  }

  sendSuccess(res, "Driver profile retrieved successfully", result);

  logActivity(req, {
    ...DRIVER_ACTIVITY,
    action: "driver.view",
    description: "Looked up a driver by phone",
    targetId: result.driver.userId,
  });
}

export async function updateDriverProfile(req: Request, res: Response) {
  const { userId } = req.validated.params as { userId: string };
  const input = req.validated.body as UpdateDriverProfileInput;

  const existing = await driverProfileModel.findByIdWithRelations(userId);
  if (!existing) {
    throw AppError.notFound(`Driver profile not found for user: ${userId}`);
  }

  await driverProfileModel.updateProfile(userId, input);
  // Going offline means not taking bookings: their waiting requests are declined (accepted trips stay).
  if (existing.driver.isOnline && input.isOnline === false) {
    await declinePendingRequests(req, userId);
  }

  const result = await driverProfileModel.findByIdWithRelations(userId);

  if (!result) {
    throw AppError.notFound(`Driver profile not found for user: ${userId}`);
  }

  sendSuccess(res, "Driver profile updated successfully", result);

  logActivity(req, {
    ...DRIVER_ACTIVITY,
    action: "driver.update",
    description: "Updated a driver profile",
    targetId: userId,
    before: existing,
    after: result,
  });
}

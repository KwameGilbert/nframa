import type { Request, Response } from "express";
import { adminUserModel } from "../models/adminUser.model.js";
import { userModel } from "../models/user.model.js";
import { logActivity } from "../services/activityLog.service.js";
import { sendAdminAccessEmail } from "../services/email.service.js";
import { notifyAdminAccess } from "../services/notificationEvents.service.js";
import { hashPassword } from "../utils/password.js";
import { AppError } from "../utils/AppError.js";
import { sendCreated, sendSuccess } from "../utils/response.js";
import { findUserOrThrow, deleteAccount } from "./user.controller.js";
import type { CreateAdminUserInput, UpdateAdminUserInput } from "../schemas/adminUser.schema.js";

const ADMIN_ACTIVITY = { module: "admin", targetType: "adminUser" } as const;

async function findAdminOrThrow(userId: string) {
  const result = await adminUserModel.findByIdWithRelations(userId);

  if (!result) {
    throw AppError.notFound(`Admin user not found for user: ${userId}`);
  }

  return result;
}

export async function listAdminUsers(_req: Request, res: Response) {
  const adminUsers = await adminUserModel.findAllWithRelations();

  sendSuccess(res, "Admin users retrieved successfully", adminUsers);
}

export async function createAdminUser(req: Request, res: Response) {
  const { password, ...input } = req.validated.body as CreateAdminUserInput;

  // Only a live admin account can get an admin record — otherwise a rider or driver could be handed admin
  // permissions (and a password) through their existing phone login.
  const user = await userModel.findById(input.userId);
  if (!user || user.deletedAt) {
    throw AppError.badRequest(`User not found: ${input.userId}`);
  }
  if (user.role !== "admin") {
    throw AppError.badRequest(
      `User ${input.userId} is a ${user.role}; only accounts with role admin can have an admin record`,
    );
  }

  const result = await adminUserModel.createAdminUser(input);

  // The password lives on the users row, not the admin extension record.
  if (password) {
    await userModel.setPassword(input.userId, await hashPassword(password));
  }

  sendCreated(res, "Admin user created successfully", result);
  void sendAdminAccessEmail(input.userId, "granted", result?.adminUser.role?.name ?? null);
  void notifyAdminAccess(input.userId, "granted");

  logActivity(req, {
    ...ADMIN_ACTIVITY,
    action: "admin.create",
    description: "Created an admin account",
    targetId: input.userId,
    after: result,
  });
}

export async function getAdminUser(req: Request, res: Response) {
  const { userId } = req.validated.params as { userId: string };

  const admin = await findAdminOrThrow(userId);
  sendSuccess(res, "Admin user retrieved successfully", admin);

  if (req.auth?.id !== userId) {
    logActivity(req, {
      ...ADMIN_ACTIVITY,
      action: "admin.view",
      description: "Viewed an admin account",
      targetId: userId,
    });
  }
}

export async function updateAdminUser(req: Request, res: Response) {
  const { userId } = req.validated.params as { userId: string };
  const input = req.validated.body as UpdateAdminUserInput;

  // Stops an admin locking themselves out, e.g. the only super admin moving to a lesser role.
  if (req.auth?.id === userId && (input.roleId !== undefined || input.status !== undefined)) {
    throw AppError.forbidden("You can't change your own role or status");
  }

  const existing = await findAdminOrThrow(userId);
  const result = await adminUserModel.updateAdminUser(userId, input);

  if (!result) {
    throw AppError.notFound(`Admin user not found for user: ${userId}`);
  }

  sendSuccess(res, "Admin user updated successfully", result);

  const roleChanged = input.roleId !== undefined && input.roleId !== existing.adminUser.roleId;
  const statusChanged = input.status !== undefined && input.status !== existing.adminUser.status;
  if (roleChanged || statusChanged) {
    void sendAdminAccessEmail(
      userId,
      "changed",
      result.adminUser.role?.name ?? null,
      statusChanged ? result.adminUser.status : undefined,
    );
    void notifyAdminAccess(userId, "changed");
  }

  logActivity(req, {
    ...ADMIN_ACTIVITY,
    action: "admin.update",
    description: "Updated an admin",
    targetId: userId,
    before: existing,
    after: result,
  });
}

// Hard-deletes the admin's user account and admin record (soft delete is disabled for now). Same guards as
// DELETE /users/:id on an admin: not yourself, and only a system-role admin can delete a system-role admin.
export async function deleteAdminUser(req: Request, res: Response) {
  const { userId } = req.validated.params as { userId: string };

  const existing = await findAdminOrThrow(userId);

  await deleteAccount(req, await findUserOrThrow(userId));

  // Soft delete, disabled for now: the row was kept, so it was re-fetched to return it with deletedAt set.
  // const result = await adminUserModel.findByIdWithRelations(userId);
  // sendSuccess(res, "Admin user deleted successfully", result);
  sendSuccess(res, "Admin user deleted successfully");

  logActivity(req, {
    ...ADMIN_ACTIVITY,
    action: "admin.delete",
    description: "Deleted an admin",
    targetId: userId,
    before: existing,
  });
}

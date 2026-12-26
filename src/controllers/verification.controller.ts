import type { Request, Response } from "express";
import { constants } from "../config/constants/index.js";
import { verificationDocumentModel } from "../models/verificationDocument.model.js";
import { verificationDocumentHistoryModel } from "../models/verificationDocumentHistory.model.js";
import { documentTypeModel } from "../models/documentType.model.js";
import { driverProfileModel } from "../models/driverProfile.model.js";
import { uploadFile, deleteFile } from "../services/storage.service.js";
import { assertPermission, assertSelfOrPermission } from "../middlewares/authorize.js";
import { logActivity } from "../services/activityLog.service.js";
import { sendDriverVerificationEmail } from "../services/email.service.js";
import { notifyDriverVerification } from "../services/notificationEvents.service.js";
import { emitToUser } from "../services/socket.service.js";
import { AppError } from "../utils/AppError.js";
import { sendSuccess, sendCreated } from "../utils/response.js";
import type {
  CreateDocumentTypeInput,
  DocumentType,
  UpdateDocumentStatusInput,
  UpdateDocumentTypeInput,
  UpdateDriverVerificationStatusInput,
} from "../schemas/verification.schema.js";

const DOCUMENT_ACTIVITY = { module: "verification", targetType: "verificationDocument" } as const;
const DOCUMENT_TYPE_ACTIVITY = { module: "verification", targetType: "documentType" } as const;
const DRIVER_ACTIVITY = { module: "verification", targetType: "driver" } as const;

// Reference data for building an upload UI: every signed-in user sees the same list of types in use.
// includeRemoved (admins with verification: read) adds the removed ones, so older documents can be named.
export async function listDocumentTypes(req: Request, res: Response) {
  const { includeRemoved = false } = req.validated.query as { includeRemoved?: boolean };
  if (includeRemoved) {
    await assertPermission(req, "verification", "read");
  }
  const types = await documentTypeModel.getAllTypes({ includeRemoved });
  sendSuccess(res, "Document types retrieved successfully", types);
}

// "Ghana Card (front)" → "GHANA_CARD_FRONT"
function codeFromName(name: string): string {
  // Split and join rather than trimming "_" with a regex, which backtracks badly on a long run of them.
  const code = name
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean)
    .join("_")
    .slice(0, 50)
    .replace(/_$/, "");
  if (!code) {
    throw AppError.badRequest("Can't make a code from this name: send a code");
  }
  return code;
}

async function findCurrentTypeOrFail(id: number): Promise<DocumentType> {
  const type = await documentTypeModel.findCurrentById(id);
  if (!type) {
    throw AppError.notFound(`Document type not found: ${id}`);
  }
  return type;
}

export async function createDocumentType(req: Request, res: Response) {
  const input = req.validated.body as CreateDocumentTypeInput;
  const type = await documentTypeModel.createType({
    ...input,
    code: input.code ?? codeFromName(input.name),
  });

  sendCreated(res, "Document type created successfully", type);

  logActivity(req, {
    ...DOCUMENT_TYPE_ACTIVITY,
    action: "verification.documentType.create",
    description: `Added the document type ${type.name}`,
    targetId: String(type.id),
    after: type,
  });
}

// Changing isRequired or hasExpiry applies from now on: approvals already given stand, and documents already
// uploaded keep the expiry date they were given.
export async function updateDocumentType(req: Request, res: Response) {
  const { documentTypeId } = req.validated.params as { documentTypeId: number };
  const before = await findCurrentTypeOrFail(documentTypeId);
  const type = await documentTypeModel.updateType(
    documentTypeId,
    req.validated.body as UpdateDocumentTypeInput,
  );
  if (!type) {
    throw AppError.notFound(`Document type not found: ${documentTypeId}`);
  }

  sendSuccess(res, "Document type updated successfully", type);

  logActivity(req, {
    ...DOCUMENT_TYPE_ACTIVITY,
    action: "verification.documentType.update",
    description: `Updated the document type ${type.name}`,
    targetId: String(type.id),
    before,
    after: type,
  });
}

// A soft delete: documents already filed under the type keep it, but drivers can no longer upload it and it
// no longer counts towards anyone's approval.
export async function deleteDocumentType(req: Request, res: Response) {
  const { documentTypeId } = req.validated.params as { documentTypeId: number };
  const before = await findCurrentTypeOrFail(documentTypeId);
  const type = await documentTypeModel.removeType(documentTypeId);
  if (!type) {
    throw AppError.notFound(`Document type not found: ${documentTypeId}`);
  }

  sendSuccess(res, "Document type removed successfully", type);

  logActivity(req, {
    ...DOCUMENT_TYPE_ACTIVITY,
    action: "verification.documentType.delete",
    description: `Removed the document type ${type.name}`,
    targetId: String(type.id),
    before,
    after: type,
  });
}

export async function uploadVerificationDocument(req: Request, res: Response) {
  if (!req.auth?.id) {
    throw AppError.unauthorized();
  }
  if (!req.file) {
    throw AppError.badRequest(
      "No file uploaded. Send it as multipart/form-data under the 'file' field",
    );
  }

  const userId = req.auth.id as string;
  const { documentTypeId: typeId } = req.validated.params as { documentTypeId: number };

  // The type must exist and not have been removed by an admin
  const docType = await documentTypeModel.findCurrentById(typeId);
  if (!docType) {
    throw AppError.badRequest(`Document type not found: ${typeId}`);
  }

  // Check if this user already submitted this document type
  const existing = await verificationDocumentModel.getDocumentByUserAndType(userId, typeId);
  if (existing && !existing.deletedAt) {
    throw AppError.conflict(
      `You already submitted a ${docType.name}. Delete it first to submit a new one.`,
    );
  }

  const uploaded = await uploadFile(
    req.file.buffer,
    `verification/${userId}`,
    req.file.originalname,
  );

  const expiresAt = docType.hasExpiry
    ? new Date(Date.now() + 365 * constants.time.DAY_MS).toISOString()
    : undefined;

  let document;
  let action: string;

  if (existing && existing.deletedAt) {
    // Replace an existing soft-deleted document
    document = await verificationDocumentModel.replaceDocument(
      existing.id,
      uploaded.fileUrl,
      uploaded.storageKey,
      expiresAt,
    );
    action = "verification.document.replace";

    // Log to history: marked as DELETED previously, now PENDING again
    await verificationDocumentHistoryModel.logStatusChange(
      existing.id,
      "DELETED",
      "PENDING",
      null,
      "Document resubmitted",
    );
  } else {
    // New document
    document = await verificationDocumentModel.uploadDocument(
      userId,
      typeId,
      uploaded.fileUrl,
      uploaded.storageKey,
      expiresAt,
    );
    action = "verification.document.upload";
  }

  sendCreated(res, "Document uploaded successfully", document);

  // Recalculate driver status: a replace should drop an approved driver back to pending if their doc was verified
  await recalculateDriverVerificationStatus(req, userId);

  logActivity(req, {
    ...DOCUMENT_ACTIVITY,
    action,
    description:
      action === "verification.document.replace"
        ? `Resubmitted a ${docType.name}`
        : `Uploaded a ${docType.name}`,
    targetId: document!.id,
    after: document,
  });
}

export async function getDriverDocuments(req: Request, res: Response) {
  if (!req.auth?.id) {
    throw AppError.unauthorized();
  }

  const userId = req.auth.id as string;
  const documents = await verificationDocumentModel.getDocumentsByUserId(userId);

  // Fetch history for each document and nest it
  const documentsWithHistory = await Promise.all(
    documents.map(async (doc) => ({
      ...doc,
      history: await verificationDocumentHistoryModel.getDocumentHistory(doc.id),
    })),
  );

  sendSuccess(res, "Documents retrieved successfully", documentsWithHistory);
}

export async function updateDocumentStatus(req: Request, res: Response) {
  const { documentId } = req.validated.params as { documentId: string };
  const input = req.validated.body as UpdateDocumentStatusInput;

  const document = await verificationDocumentModel.findById(documentId);
  if (!document) {
    throw AppError.notFound(`Document not found: ${documentId}`);
  }

  const verifiedBy = req.auth?.id as string | undefined;
  const updated = await verificationDocumentModel.updateStatus(
    documentId,
    input.status,
    verifiedBy,
    input.notes,
  );

  // Log the status change to history
  await verificationDocumentHistoryModel.logStatusChange(
    documentId,
    document.status, // previous status
    input.status, // new status
    verifiedBy || null,
    input.notes, // reason for the change
  );

  // Recalculate driver verification status
  await recalculateDriverVerificationStatus(req, document.userId);

  sendSuccess(res, "Document status updated successfully", updated);

  logActivity(req, {
    ...DOCUMENT_ACTIVITY,
    action: "verification.document.review",
    description: `Marked a verification document ${input.status.toLowerCase().replace("_", " ")}`,
    targetId: documentId,
    before: document,
    after: updated,
  });
}

export async function getDocumentHistory(req: Request, res: Response) {
  const { documentId } = req.validated.params as { documentId: string };

  const document = await verificationDocumentModel.findById(documentId);
  if (!document) {
    throw AppError.notFound(`Document not found: ${documentId}`);
  }
  await assertSelfOrPermission(req, document.userId, "verification", "read");

  const history = await verificationDocumentHistoryModel.getDocumentHistory(documentId);

  sendSuccess(res, "Document history retrieved successfully", history);

  if (req.auth?.id !== document.userId) {
    logActivity(req, {
      ...DOCUMENT_ACTIVITY,
      action: "verification.document.history.view",
      description: "Viewed a verification document's history",
      targetId: documentId,
    });
  }
}

export async function deleteVerificationDocument(req: Request, res: Response) {
  const { documentId } = req.validated.params as { documentId: string };

  const document = await verificationDocumentModel.findById(documentId);
  if (!document) {
    throw AppError.notFound(`Document not found: ${documentId}`);
  }

  if (document.deletedAt) {
    throw AppError.conflict("Document is already deleted");
  }

  await assertSelfOrPermission(req, document.userId, "verification", "delete");

  // Soft delete, disabled for now in favour of a hard delete:
  // const deleted = await verificationDocumentModel.softDelete(documentId);
  await verificationDocumentModel.remove(documentId);

  // Best-effort cleanup of the stored file; don't fail the request if storage is unreachable
  deleteFile(document.storageKey).catch(() => undefined);

  // Soft delete only: the history rows now cascade with the document, so there's nothing to log against.
  // // Log to history: status changed to DELETED
  // await verificationDocumentHistoryModel.logStatusChange(
  //   documentId,
  //   document.status,
  //   "DELETED",
  //   null,
  // );

  // Recalculate driver status: if they were approved, deleting a verified document drops them to pending
  await recalculateDriverVerificationStatus(req, document.userId);

  sendSuccess(res, "Document deleted successfully");

  logActivity(req, {
    ...DOCUMENT_ACTIVITY,
    action: "verification.document.delete",
    description: "Deleted a verification document",
    targetId: documentId,
    before: document,
  });
}

export async function listPendingDocuments(req: Request, res: Response) {
  const pending = await verificationDocumentModel.getPendingDocumentsWithDetails();
  sendSuccess(res, "Pending documents retrieved", pending);

  logActivity(req, {
    ...DOCUMENT_ACTIVITY,
    action: "verification.pending.view",
    description: `Viewed ${pending.length} pending verification document(s)`,
  });
}

export async function updateDriverVerificationStatus(req: Request, res: Response) {
  const { userId } = req.validated.params as { userId: string };
  const input = req.validated.body as UpdateDriverVerificationStatusInput;

  const existing = await driverProfileModel.findByIdWithRelations(userId);
  if (!existing) {
    throw AppError.notFound(`Driver profile not found for user: ${userId}`);
  }

  if (input.verificationStatus === "approved") {
    await assertReadyForApproval(userId);
  }

  // Update driver's verification status
  await driverProfileModel.updateVerificationStatus(userId, input.verificationStatus);

  // Fetch full driver profile with relations
  const result = await driverProfileModel.findByIdWithRelations(userId);

  if (!result) {
    throw AppError.notFound(`Driver profile not found for user: ${userId}`);
  }

  sendSuccess(res, "Driver verification status updated successfully", result);

  if (existing.driver.verificationStatus !== input.verificationStatus) {
    emitToUser(userId, "driver:verification_status_changed", {
      userId,
      verificationStatus: input.verificationStatus,
      previousStatus: existing.driver.verificationStatus,
    });
    void sendDriverVerificationEmail(userId, input.verificationStatus);
    void notifyDriverVerification(userId, input.verificationStatus);
  }

  logActivity(req, {
    ...DRIVER_ACTIVITY,
    action: "verification.driver.update",
    description: `Marked a driver ${input.verificationStatus}`,
    targetId: userId,
    before: existing,
    after: result,
  });
}

// Approval is only possible once the driver has submitted a document of every required type, and every
// document they've submitted is verified and in date.
async function assertReadyForApproval(userId: string) {
  const [documents, requiredTypes] = await Promise.all([
    verificationDocumentModel.getCurrentDocumentsByUserId(userId),
    documentTypeModel.getRequiredTypes(),
  ]);

  const submitted = new Set(documents.map((doc) => doc.documentTypeId));
  const missing = requiredTypes.filter((type) => !submitted.has(type.id));
  if (missing.length > 0) {
    throw AppError.badRequest(
      `Cannot approve driver: missing required document(s): ${missing.map((type) => type.name).join(", ")}`,
    );
  }

  if (documents.length === 0) {
    throw AppError.badRequest("Cannot approve driver: no documents submitted");
  }

  const unverifiedDocs = documents.filter((doc) => doc.status !== "VERIFIED");
  if (unverifiedDocs.length > 0) {
    throw AppError.badRequest(
      `Cannot approve driver: ${unverifiedDocs.length} document(s) not yet verified`,
    );
  }

  const now = new Date();
  const expiredDocs = documents.filter((doc) => doc.expiresAt && new Date(doc.expiresAt) < now);
  if (expiredDocs.length > 0) {
    throw AppError.badRequest(
      `Cannot approve driver: ${expiredDocs.length} document(s) have expired`,
    );
  }
}

// Helper: Recalculate driver verification status based on document statuses
async function recalculateDriverVerificationStatus(req: Request, userId: string): Promise<void> {
  const [documents, driverProfile] = await Promise.all([
    verificationDocumentModel.getCurrentDocumentsByUserId(userId),
    driverProfileModel.findById(userId),
  ]);
  if (!driverProfile) {
    return;
  }

  // Count statuses
  const statuses = documents.reduce(
    (acc, doc) => {
      acc[doc.status] = (acc[doc.status] || 0) + 1;
      return acc;
    },
    {} as Record<string, number>,
  );

  let newStatus: "unverified" | "pending" | "approved" | "rejected" | "expiring" = "unverified";

  // Logic: driver's verification status = worst case of all docs
  if (statuses.REJECTED && statuses.REJECTED > 0) {
    newStatus = "rejected";
  } else if (statuses.EXPIRED && statuses.EXPIRED > 0) {
    newStatus = "expiring";
  } else if (statuses.PENDING && statuses.PENDING > 0) {
    newStatus = "pending";
  } else if (statuses["UNDER_REVIEW"] && statuses["UNDER_REVIEW"] > 0) {
    newStatus = "pending";
  } else if (documents.length > 0 && statuses.VERIFIED === documents.length) {
    // Approval is an admin's decision (PATCH /admin/driver/:userId/verification), never automatic: with every
    // document verified the driver waits in pending for it, and a driver already approved stays approved.
    newStatus = driverProfile.verificationStatus === "approved" ? "approved" : "pending";
  }

  if (driverProfile.verificationStatus !== newStatus) {
    await driverProfileModel.updateVerificationStatus(userId, newStatus);

    emitToUser(userId, "driver:verification_status_changed", {
      userId,
      verificationStatus: newStatus,
      previousStatus: driverProfile.verificationStatus,
    });
    void sendDriverVerificationEmail(userId, newStatus);
    void notifyDriverVerification(userId, newStatus);

    // Its own entry: the admin reviewed one document, but this changed the driver as a whole.
    logActivity(req, {
      ...DRIVER_ACTIVITY,
      action: "verification.driver.recalculate",
      description: `Driver's verification status changed to ${newStatus} after a document review`,
      targetId: userId,
      before: { verificationStatus: driverProfile.verificationStatus },
      after: { verificationStatus: newStatus },
    });
  }
}

import { BaseModel } from "./BaseModel.js";
import type { VerificationDocument } from "../schemas/verification.schema.js";

// storageKey exists on the row but is never part of the public response shape (see
// excludedColumns below) — it's only needed internally, to delete the underlying file later.
export type VerificationDocumentRow = VerificationDocument & {
  storageKey: string;
};

// Columns safe to return to clients. Custom queries below use `this.table` directly, which — unlike
// findById/findOne/updateById — doesn't run through BaseModel's sanitize(), so they select these
// explicitly instead of `.select("*")` to keep storageKey from ever reaching a response.
const PUBLIC_COLUMNS = [
  "id",
  "userId",
  "documentTypeId",
  "fileUrl",
  "status",
  "expiresAt",
  "notes",
  "uploadedAt",
  "verifiedAt",
  "verifiedBy",
  "deletedAt",
  "createdAt",
  "updatedAt",
];

export class VerificationDocumentModel extends BaseModel<VerificationDocumentRow> {
  protected readonly tableName = "verificationDocuments";
  protected readonly excludedColumns = ["storageKey"];

  async uploadDocument(
    userId: string,
    documentTypeId: number,
    fileUrl: string,
    storageKey: string,
    expiresAt?: string,
  ): Promise<VerificationDocumentRow> {
    return this.insert({
      userId,
      documentTypeId,
      fileUrl,
      storageKey,
      expiresAt,
      status: "PENDING",
    } as unknown as Partial<VerificationDocumentRow>);
  }

  async getDocumentsByUserId(userId: string): Promise<VerificationDocumentRow[]> {
    return this.table
      .where({ userId })
      .whereNull("deletedAt")
      .select(PUBLIC_COLUMNS)
      .orderBy("createdAt", "desc");
  }

  // Only documents of types still in use: one filed under a type an admin removed no longer counts
  // towards (or against) the driver's approval.
  async getCurrentDocumentsByUserId(userId: string): Promise<VerificationDocumentRow[]> {
    return this.table
      .join("documentTypes", "verificationDocuments.documentTypeId", "documentTypes.id")
      .where("verificationDocuments.userId", userId)
      .whereNull("verificationDocuments.deletedAt")
      .whereNull("documentTypes.deletedAt")
      .select(PUBLIC_COLUMNS.map((column) => `verificationDocuments.${column}`))
      .orderBy("verificationDocuments.createdAt", "desc");
  }

  async getDocumentsByType(documentTypeId: number): Promise<VerificationDocumentRow[]> {
    return this.table
      .where({ documentTypeId })
      .whereNull("deletedAt")
      .select(PUBLIC_COLUMNS)
      .orderBy("uploadedAt", "desc");
  }

  // Kept internal (includes storageKey) — used to check for a prior submission before insert, and
  // by the caller to delete the old file if the driver is ever allowed to resubmit.
  async getDocumentByUserAndType(
    userId: string,
    documentTypeId: number,
  ): Promise<VerificationDocumentRow | undefined> {
    return this.table.where({ userId, documentTypeId }).first();
  }

  async updateStatus(
    id: string,
    status: string,
    verifiedBy?: string,
    notes?: string,
  ): Promise<VerificationDocumentRow | undefined> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updates: Record<string, any> = {
      status,
      updatedAt: new Date(),
    };

    if (notes !== undefined) {
      updates.notes = notes;
    }

    if (status === "VERIFIED") {
      updates.verifiedAt = new Date();
      if (verifiedBy) {
        updates.verifiedBy = verifiedBy;
      }
    }

    await this.table.where({ id }).update(updates);
    return this.findById(id);
  }

  async getExpiredDocuments(): Promise<VerificationDocumentRow[]> {
    return this.table
      .where({ status: "VERIFIED" })
      .whereNull("deletedAt")
      .whereNotNull("expiresAt")
      .where("expiresAt", "<", new Date());
  }

  async softDelete(id: string): Promise<VerificationDocumentRow | undefined> {
    const now = new Date();
    await this.table.where({ id }).update({ deletedAt: now, updatedAt: now });
    return this.findById(id);
  }

  // Hard delete: its history rows cascade.
  async remove(id: string): Promise<void> {
    await this.table.where({ id }).del();
  }

  async replaceDocument(
    id: string,
    fileUrl: string,
    storageKey: string,
    expiresAt?: string,
  ): Promise<VerificationDocumentRow | undefined> {
    await this.table.where({ id }).update({
      fileUrl,
      storageKey,
      status: "PENDING",
      expiresAt: expiresAt || null,
      uploadedAt: new Date(),
      deletedAt: null,
      notes: null,
      verifiedAt: null,
      verifiedBy: null,
      updatedAt: new Date(),
    });
    return this.findById(id);
  }

  async countByUserAndStatus(userId: string, status: string): Promise<number> {
    const result = await this.table.where({ userId, status }).count("*", { as: "count" }).first();
    return Number((result as Record<string, unknown>)?.count) || 0;
  }

  async getAllVerifiedCount(userId: string): Promise<number> {
    const result = await this.table
      .where({ userId, status: "VERIFIED" })
      .count("*", { as: "count" })
      .first();
    return Number((result as Record<string, unknown>)?.count) || 0;
  }

  async getAnyRejectedCount(userId: string): Promise<number> {
    const result = await this.table
      .where({ userId, status: "REJECTED" })
      .count("*", { as: "count" })
      .first();
    return Number((result as Record<string, unknown>)?.count) || 0;
  }

  async getPendingDocumentsWithDetails() {
    return (
      this.table
        // Table-qualified: unqualified "status" is ambiguous once joined with users, which has its own.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .where((qb: any) => {
          qb.where({ "verificationDocuments.status": "PENDING" }).orWhere({
            "verificationDocuments.status": "UNDER_REVIEW",
          });
        })
        .whereNull("verificationDocuments.deletedAt")
        .join("users", "verificationDocuments.userId", "users.id")
        .whereNull("users.deletedAt")
        .join("documentTypes", "verificationDocuments.documentTypeId", "documentTypes.id")
        .select(
          ...PUBLIC_COLUMNS.map((column) => `verificationDocuments.${column}`),
          "users.fullName",
          "users.email",
          "users.phoneNumber",
          "documentTypes.code as documentTypeCode",
          "documentTypes.name as documentTypeName",
        )
        .orderBy("verificationDocuments.uploadedAt", "asc")
    );
  }
}

export const verificationDocumentModel = new VerificationDocumentModel();

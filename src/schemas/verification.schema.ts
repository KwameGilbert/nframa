import { z } from "zod";

export const documentStatusSchema = z
  .enum(["PENDING", "UNDER_REVIEW", "VERIFIED", "REJECTED", "EXPIRED"])
  .meta({
    description:
      "PENDING: submitted, awaiting review; UNDER_REVIEW: admin is reviewing; VERIFIED: approved; REJECTED: not accepted; EXPIRED: was verified but expired",
    example: "VERIFIED",
  });

export type DocumentStatus = z.infer<typeof documentStatusSchema>;

export const uploadParamsSchema = z.object({
  documentTypeId: z.coerce.number().int().positive(),
});

export type UploadParamsInput = z.infer<typeof uploadParamsSchema>;

// The route segment is :documentId, not :id — common.schema.ts's idParamsSchema wouldn't match it.
export const documentIdParamsSchema = z.object({
  documentId: z.uuid(),
});

export type DocumentIdParamsInput = z.infer<typeof documentIdParamsSchema>;

export const documentTypeSchema = z.object({
  id: z.number().int(),
  code: z.string().meta({
    description: "Machine identifier like NATIONAL_ID, DRIVERS_LICENSE",
    example: "DRIVERS_LICENSE",
  }),
  name: z.string().meta({ example: "Driver's License" }),
  description: z.string().nullable(),
  hasExpiry: z
    .boolean()
    .meta({ description: "Whether this document type expires and needs renewal" }),
  isRequired: z.boolean().meta({
    description: "Whether a driver must submit this document type before they can be approved",
  }),
  deletedAt: z.iso.datetime().nullable().meta({
    description:
      "When an admin removed this type; always null unless the list was read with includeRemoved=true",
  }),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export type DocumentType = z.infer<typeof documentTypeSchema>;

export const documentTypeParamsSchema = z.object({
  documentTypeId: z.coerce.number().int().positive(),
});

export const listDocumentTypesQuerySchema = z.object({
  includeRemoved: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional()
    .meta({
      description:
        "Also return types an admin has removed (with deletedAt set), so older documents can still be named. Needs verification: read.",
      example: "true",
    }),
});

const documentTypeNameSchema = z.string().trim().min(1).max(100).meta({ example: "Ghana Card" });
const documentTypeDescriptionSchema = z
  .string()
  .trim()
  .max(500)
  .nullable()
  .meta({ example: "Front and back of your Ghana Card" });
const hasExpirySchema = z.boolean().meta({
  description: "Whether an uploaded document of this type expires (a year after upload)",
});
const isRequiredSchema = z.boolean().meta({
  description: "Whether a driver must submit this type before they can be approved",
});

export const createDocumentTypeSchema = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^[A-Z0-9_]+$/, "Use capital letters, digits and underscores only")
      .max(50)
      .optional()
      .meta({
        description:
          "Machine identifier; derived from name when left out (Ghana Card → GHANA_CARD). Can't be changed later.",
        example: "GHANA_CARD",
      }),
    name: documentTypeNameSchema,
    description: documentTypeDescriptionSchema.optional(),
    hasExpiry: hasExpirySchema.default(false),
    isRequired: isRequiredSchema.default(true),
  })
  .meta({ description: "Add a document type drivers can be asked to submit (admin only)" });

export type CreateDocumentTypeInput = z.infer<typeof createDocumentTypeSchema>;

// code is left out on purpose: clients may key off it, and existing documents were filed under it.
export const updateDocumentTypeSchema = z
  .object({
    name: documentTypeNameSchema.optional(),
    description: documentTypeDescriptionSchema.optional(),
    hasExpiry: hasExpirySchema.optional(),
    isRequired: isRequiredSchema.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, "Send at least one field to change")
  .meta({ description: "Change a document type's name, description, expiry or required flag" });

export type UpdateDocumentTypeInput = z.infer<typeof updateDocumentTypeSchema>;

export const verificationDocumentResponseSchema = z.object({
  id: z.uuid(),
  userId: z.uuid(),
  documentTypeId: z.number().int(),
  fileUrl: z
    .string()
    .url()
    .meta({ description: "S3 path or public URL where the document is stored" }),
  status: documentStatusSchema,
  expiresAt: z.iso
    .datetime()
    .nullable()
    .meta({ description: "When this document expires (if applicable)" }),
  notes: z
    .string()
    .nullable()
    .meta({ description: "Admin notes: rejection reason, or other relevant info" }),
  uploadedAt: z.iso.datetime(),
  verifiedAt: z.iso.datetime().nullable(),
  verifiedBy: z.uuid().nullable(),
  deletedAt: z.iso
    .datetime()
    .nullable()
    .meta({ description: "When the document was soft-deleted" }),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export type VerificationDocument = z.infer<typeof verificationDocumentResponseSchema>;

export const verificationDocumentHistoryResponseSchema = z.object({
  id: z.uuid(),
  documentId: z.uuid(),
  previousStatus: z
    .string()
    .nullable()
    .meta({ description: "Status before this change, null if this was the initial submission" }),
  newStatus: z.string().meta({ description: "Status after this change" }),
  changedBy: z
    .uuid()
    .nullable()
    .meta({ description: "Admin who made the change, null if system-generated" }),
  notes: z
    .string()
    .nullable()
    .meta({ description: "Why the change was made: rejection reason, notes added, etc." }),
  changedAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
});

export type VerificationDocumentHistoryResponse = z.infer<
  typeof verificationDocumentHistoryResponseSchema
>;

export const verificationDocumentWithHistorySchema = verificationDocumentResponseSchema.extend({
  history: z.array(verificationDocumentHistoryResponseSchema).meta({
    description: "Complete status change history for this document, newest-first",
  }),
});

export type VerificationDocumentWithHistory = z.infer<typeof verificationDocumentWithHistorySchema>;

export const updateDocumentStatusSchema = z
  .object({
    status: documentStatusSchema,
    notes: z
      .string()
      .optional()
      .meta({ description: "Admin notes: rejection reason or status comments" }),
  })
  .meta({ description: "Update a document's verification status (admin only)" });

export type UpdateDocumentStatusInput = z.infer<typeof updateDocumentStatusSchema>;

export const driverVerificationStatusSchema = z
  .enum(["unverified", "pending", "approved", "rejected", "expiring"])
  .meta({
    description:
      "unverified: no documents submitted; pending: documents awaiting or under review, or all verified and awaiting an admin's approval; approved: an admin approved the driver (only possible once a document of every required type is submitted, verified and in date — never set automatically); rejected: one or more documents rejected; expiring: approved but expiration date approaching",
    example: "approved",
  });

export const updateDriverVerificationStatusSchema = z
  .object({
    verificationStatus: driverVerificationStatusSchema,
    notes: z
      .string()
      .optional()
      .meta({ description: "Admin notes: reason for status change or other context" }),
  })
  .meta({ description: "Update a driver's overall verification status (admin only)" });

export type UpdateDriverVerificationStatusInput = z.infer<
  typeof updateDriverVerificationStatusSchema
>;

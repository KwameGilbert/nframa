// What may be uploaded and how big. Support chat attachments are in config/supportAttachments.ts.

export const MEGABYTE = 1024 * 1024;

export const IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"];
// Each image, where several can be sent together.
export const MAX_IMAGE_BYTES = 5 * MEGABYTE;

export const FILE_MIME_TYPES = [...IMAGE_MIME_TYPES, "application/pdf"];
export const MAX_FILE_BYTES = 10 * MEGABYTE;

export const MAX_REPORT_EVIDENCE = 5;

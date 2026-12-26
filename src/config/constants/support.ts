// Support tickets and their chat.

export const SUPPORT_STATUSES = [
  "open",
  "inProgress",
  "awaitingUser",
  "resolved",
  "closed",
] as const;
export type SupportStatus = (typeof SUPPORT_STATUSES)[number];

// Tickets still being worked on.
export const ACTIVE_STATUSES: SupportStatus[] = ["open", "inProgress", "awaitingUser"];

// How much of the last message a ticket list shows.
export const PREVIEW_LENGTH = 120;

// Search also finds near matches of a term this long, when they are at least this similar (0 to 1).
export const FUZZY_MIN_LENGTH = 4;
export const FUZZY_THRESHOLD = 0.5;

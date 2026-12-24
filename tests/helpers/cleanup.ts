import { randomUUID } from "node:crypto";
import db from "../../src/database/knex.js";
import { flushActivityLogs } from "../../src/services/activityLog.service.js";
import { flushNotifications } from "../../src/services/notification.service.js";

type Criteria = Record<string, string>;

// Every request this test file sends carries an X-Request-Id starting with this (see api.ts), which the
// activity log records — so the file's log entries can be found and deleted without touching real ones.
export const REQUEST_ID_PREFIX = `test-${randomUUID()}-`;

const tracked: { table: string; criteria: Criteria }[] = [];

// Called by every helper that creates a row through the API, so cleanupTestData() removes it once this
// test file's run finishes. Never call this for the seeded super admin (loginAsSuperAdmin) — it isn't
// test-created data and must survive the run, same as before this file existed.
export function trackForCleanup(table: string, criteria: Criteria): void {
  tracked.push({ table, criteria });
}

// Children before the parents they reference, so a delete is never blocked by a foreign key.
// carOwnerProfiles/riderProfiles/adminUsers/vehicles have no ON DELETE action on their users FK, and
// adminUsers.roleId is ON DELETE RESTRICT — those rows must go before the user/role they reference.
// verificationDocuments/verificationDocumentHistory/rolePermissions cascade on their own when their
// parent is deleted; they're listed anyway so the order stays self-documenting.
const DELETE_ORDER = [
  "broadcasts", // SET NULL on users; listed first so the order stays self-documenting
  "supportTicketMessages", // cascades with its ticket; listed first so the order stays self-documenting
  "supportTickets", // FK on supportCategories (RESTRICT), users, trips, transactions, payouts
  "supportCategories", // RESTRICT from supportTickets
  "notifications", // cascades with its user; listed first so the order stays self-documenting
  "pushDevices", // cascades with its user; listed first so the order stays self-documenting
  "socialAccounts", // cascades with its user; listed first so the order stays self-documenting
  "tripReports", // cascades with its trip or users; listed first so the order stays self-documenting
  "tripReviews", // cascades with its trip or user; listed first so the order stays self-documenting
  "payouts", // FK on payoutMethods (SET NULL), users and transactions (RESTRICT): before transactions
  "payoutMethods", // FK on paymentMethods and users
  "paymentMethods", // FK on users
  "transactions", // ON DELETE RESTRICT on users and trips: a ledger never vanishes with its user or trip
  "trips", // ON DELETE RESTRICT on users and driverCommutes
  "wallets",
  "sosIncidents",
  "verificationDocumentHistory",
  "verificationDocuments",
  "documentTypes", // RESTRICT from verificationDocuments: after them
  "vehicles",
  "emergencyContacts",
  "driverCommutes",
  "carOwnerProfiles",
  "riderProfiles",
  "adminUsers",
  "authSessions",
  "otpCodes",
  "roles",
  "settings",
  "users",
];

// Run once per test file, from tests/setup.ts's afterAll, before that file's connection pool closes.
export async function cleanupTestData(): Promise<void> {
  // A delivery still in flight would write an inbox row after its user is deleted.
  await flushNotifications();
  await flushActivityLogs();
  await db("activityLogs").where("requestId", "like", `${REQUEST_ID_PREFIX}%`).del();

  // A completed trip's platformFee row has no userId, so no transactions criteria finds it: delete it by trip,
  // or it would block the trip's delete (RESTRICT).
  const tripCriteria = tracked.filter((t) => t.table === "trips").map((t) => t.criteria);
  if (tripCriteria.length > 0) {
    await db.transaction(async (trx) => {
      await trx.raw(`SET LOCAL ledger.allowDelete = 'on'`);
      for (const criteria of tripCriteria) {
        await trx("transactions")
          .where({ account: "platform" })
          .whereIn("tripId", trx("trips").select("id").where(criteria))
          .del();
      }
    });
  }

  for (const table of DELETE_ORDER) {
    for (const { criteria } of tracked.filter((t) => t.table === table)) {
      if (table === "transactions") {
        // The ledger is append-only (transactionsAppendOnly trigger); only test cleanup may delete from it.
        await db.transaction(async (trx) => {
          await trx.raw(`SET LOCAL ledger.allowDelete = 'on'`);
          await trx(table).where(criteria).del();
        });
      } else {
        await db(table).where(criteria).del();
      }
    }
  }
  tracked.length = 0;
}

import type { Knex } from "knex";

const OLD_STATUSES = [
  "pending",
  "accepted",
  "declined",
  "cancelled",
  "boarded",
  "completed",
  "no_show",
  "expired",
];
const list = (values: string[]) => values.map((value) => `'${value}'`).join(", ");

async function setStatuses(knex: Knex, statuses: string[], active: string[]) {
  await knex.raw(`
    ALTER TABLE "trips" DROP CONSTRAINT IF EXISTS "trips_status_check";
    ALTER TABLE "trips" ADD CONSTRAINT "trips_status_check" CHECK ("status" IN (${list(statuses)}));
    DROP INDEX IF EXISTS "trips_one_active_per_rider";
    CREATE UNIQUE INDEX "trips_one_active_per_rider" ON "trips" ("riderUserId", "commuteId", "tripDate")
      WHERE "status" IN (${list(active)});
  `);
}

// Lets a rider pay for a trip directly (mobile_money, on the payment gateway's page) instead of from their wallet.
// Such a trip starts awaiting_payment, and only becomes a request the driver sees once paid (paidAt).
// paidTransactionId is the payment that covered it. No foreign key: transactions already point at trips.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("trips", (table) => {
    table
      .text("paymentMethod")
      .notNullable()
      .defaultTo("wallet")
      .checkIn(["wallet", "mobile_money"], "trips_payment_method_check");
    table.timestamp("paidAt").nullable();
    table.uuid("paidTransactionId").nullable();
  });
  await setStatuses(
    knex,
    ["awaiting_payment", ...OLD_STATUSES],
    ["awaiting_payment", "pending", "accepted", "boarded"],
  );
}

export async function down(knex: Knex): Promise<void> {
  // An unpaid trip holds no money, so expiring it loses nothing.
  await knex("trips")
    .where({ status: "awaiting_payment" })
    .update({ status: "expired", expiresAt: null });
  // The old code never holds money for a pending trip: it would hold it again on accept, and never give it back on
  // expiry. So those holds go back to the riders' available balance; the requests stay and are held on accept.
  await knex.raw(`
    UPDATE "wallets" w SET "heldAmount" = w."heldAmount" - t."held", "updatedAt" = now()
    FROM (
      SELECT "riderUserId", sum("heldAmount") AS "held" FROM "trips"
      WHERE "status" = 'pending' AND "heldAmount" > 0 GROUP BY "riderUserId"
    ) t WHERE t."riderUserId" = w."userId";
    UPDATE "trips" SET "heldAmount" = 0 WHERE "status" = 'pending' AND "heldAmount" > 0;
  `);
  await setStatuses(knex, OLD_STATUSES, ["pending", "accepted", "boarded"]);
  await knex.schema.alterTable("trips", (table) => {
    table.dropColumns("paymentMethod", "paidAt", "paidTransactionId");
  });
}

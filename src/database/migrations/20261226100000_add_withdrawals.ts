import type { Knex } from "knex";

// payouts now serves riders and drivers, and records where each payout goes and how it was sent.
// - driverUserId becomes userId.
// - destination is a copy of the account details taken when the payout is asked for: payment methods are hard-deleted,
//   and what staff approve must be what gets paid.
// - fee is the part of amount kept for the transfer; the person receives amount - fee.
// - provider and providerReference are set when it's handed to a payment gateway, before the gateway is called.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("payouts", (table) => {
    table.renameColumn("driverUserId", "userId");
  });
  await knex.raw(`ALTER INDEX "payouts_one_open_per_driver" RENAME TO "payouts_one_open_per_user"`);
  await knex.schema.alterTable("payouts", (table) => {
    table.uuid("paymentMethodId").references("id").inTable("paymentMethods").onDelete("SET NULL");
    table.jsonb("destination");
    table.decimal("fee", 12, 2).notNullable().defaultTo(0);
    table.string("provider", 20);
    table.string("providerReference", 100).unique();
    table.text("failureReason");
  });
  await knex.raw(
    `ALTER TABLE "payouts" ADD CONSTRAINT "payouts_fee_check" CHECK ("fee" >= 0 AND "fee" < "amount")`,
  );

  // Drivers' earlier payouts: where their payout method points today.
  await knex.raw(`
    UPDATE "payouts" p
    SET "paymentMethodId" = pay."id",
        "destination" = jsonb_build_object(
          'type', pay."type",
          'displayName', pay."displayName",
          'name', coalesce(pay."metadata"->>'accountName', u."fullName", 'Nframa user'),
          'details', pay."metadata"
        )
    FROM "payoutMethods" pm, "paymentMethods" pay, "users" u
    WHERE pm."id" = p."payoutMethodId" AND pay."id" = pm."paymentMethodId" AND u."id" = p."userId"
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`ALTER TABLE "payouts" DROP CONSTRAINT "payouts_fee_check"`);
  await knex.schema.alterTable("payouts", (table) => {
    table.dropColumns(
      "paymentMethodId",
      "destination",
      "fee",
      "provider",
      "providerReference",
      "failureReason",
    );
  });
  await knex.raw(`ALTER INDEX "payouts_one_open_per_user" RENAME TO "payouts_one_open_per_driver"`);
  await knex.schema.alterTable("payouts", (table) => {
    table.renameColumn("userId", "driverUserId");
  });
}

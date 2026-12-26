import type { Knex } from "knex";

// The name a mobile money number or bank account is registered to, as the payment gateway reports it. For staff only:
// shown to the person saving the account, it would tell them who owns any number.
// - registeredName is null when the gateway couldn't say, or can't look names up.
// - verifiedByName is true when that name matching the person's own verified the account, rather than staff.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("paymentMethods", (table) => {
    table.text("registeredName");
    table.boolean("verifiedByName").notNullable().defaultTo(false);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("paymentMethods", (table) => {
    table.dropColumns("registeredName", "verifiedByName");
  });
}

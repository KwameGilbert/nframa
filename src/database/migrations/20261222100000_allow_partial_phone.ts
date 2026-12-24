import type { Knex } from "knex";

// A phone's country code and number may now be set one at a time (e.g. cell by cell in a database editor), so
// chk_users_phoneComplete goes. The app still always writes both together. A half-set phone signs no one in: phone
// login matches on both columns.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("users", (table) => {
    table.dropChecks("chk_users_phoneComplete");
  });
}

// A country code without a number means nothing, so it is cleared first. A number without a country code is left
// for a person to fix: the check then fails to come back, and the rollback stops with that error.
export async function down(knex: Knex): Promise<void> {
  await knex("users")
    .whereNull("phoneNumber")
    .whereNotNull("phoneCountryCode")
    .update({ phoneCountryCode: null });
  await knex.schema.alterTable("users", (table) => {
    table.check(
      '("phoneCountryCode" IS NULL) = ("phoneNumber" IS NULL)',
      [],
      "chk_users_phoneComplete",
    );
  });
}

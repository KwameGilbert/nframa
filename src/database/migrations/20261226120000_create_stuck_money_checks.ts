import type { Knex } from "knex";

// The last checks of payments (transactions) and withdrawals (payouts) still open after days, so staff are told about
// each only once. Kept apart from both tables: it's bookkeeping, not part of either record.
// - createdAt is the first try; doneAt is set once the gateway answered or staff were told, and null while it's retried.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("stuckMoneyChecks", (table) => {
    table.uuid("targetId").primary();
    table.timestamp("createdAt", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp("doneAt", { useTz: true });
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable("stuckMoneyChecks");
}

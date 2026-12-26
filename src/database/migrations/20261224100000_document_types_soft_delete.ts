import type { Knex } from "knex";

// Admins can now add, edit and remove document types. A removed type is soft-deleted (deletedAt) rather
// than dropped, because drivers' uploaded documents reference it and must keep their history. Its code is
// freed for reuse: the plain unique constraint becomes a partial one over the types still in use.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("documentTypes", (table) => {
    table.timestamp("deletedAt", { useTz: true });
    table.dropUnique(["code"]);
  });
  await knex.schema.raw(
    `CREATE UNIQUE INDEX "documentTypes_code_active_unique" ON "documentTypes"("code") WHERE "deletedAt" IS NULL`,
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.raw(`DROP INDEX IF EXISTS "documentTypes_code_active_unique"`);
  await knex.schema.alterTable("documentTypes", (table) => {
    table.unique(["code"]);
    table.dropColumn("deletedAt");
  });
}

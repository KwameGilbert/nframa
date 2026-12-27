import type { Knex } from "knex";

// Payment methods are verified as they're saved now, with no staff review. The ones still waiting for staff would wait
// forever, so they're verified too, and each person without a primary method gets their oldest verified one. The ones
// staff rejected stay rejected.
export async function up(knex: Knex): Promise<void> {
  await knex("paymentMethods").where({ verificationStatus: "pending", isActive: true }).update({
    verificationStatus: "verified",
    isVerified: true,
    verificationCompletedAt: knex.fn.now(),
    updatedAt: knex.fn.now(),
  });
  await knex.raw(`
    UPDATE "paymentMethods" SET "isPrimary" = true
    WHERE "id" IN (
      SELECT DISTINCT ON (m."userId") m."id" FROM "paymentMethods" m
      WHERE m."isActive" AND m."isVerified"
        AND NOT EXISTS (
          SELECT 1 FROM "paymentMethods" p
          WHERE p."userId" = m."userId" AND p."isActive" AND p."isPrimary"
        )
      ORDER BY m."userId", m."createdAt", m."id"
    )
  `);
}

// Nothing to undo: which ones were waiting isn't recorded, and they work the same on the older code.
export async function down(): Promise<void> {}

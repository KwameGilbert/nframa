import type { Knex } from "knex";

// isOnline now decides whether a driver can be booked: offline drivers' commutes are hidden from riders.
// It defaults to false and used to change nothing, so most drivers never switched it on. Drivers with an
// active commute are set online once here, so nobody bookable disappears when this ships; from then on the
// driver's own switch decides.
export async function up(knex: Knex): Promise<void> {
  await knex("carOwnerProfiles")
    .whereIn("userId", knex("driverCommutes").where({ isActive: true }).select("userId"))
    .update({ isOnline: true });
}

// Nothing to undo: which drivers were offline before isn't recorded, and leaving them online is harmless.
export async function down(): Promise<void> {}

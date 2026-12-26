import type { Knex } from "knex";

// The road a commute follows, so riders' stops are checked against it rather than a straight line.
// - routeLine is Google's encoded polyline; null until it's fetched (refreshCommuteRoutes fills existing commutes).
// - routeSavedAt is when Google was last asked for it, whether or not it had a road.
// - the four edges are the area the road covers, for finding the commutes that pass near a point. Null means the
//   area between the start and the end.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("driverCommutes", (table) => {
    table.text("routeLine");
    table.timestamp("routeSavedAt", { useTz: true });
    table.decimal("routeSouth", 9, 6);
    table.decimal("routeWest", 9, 6);
    table.decimal("routeNorth", 9, 6);
    table.decimal("routeEast", 9, 6);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("driverCommutes", (table) => {
    table.dropColumns(
      "routeLine",
      "routeSavedAt",
      "routeSouth",
      "routeWest",
      "routeNorth",
      "routeEast",
    );
  });
}

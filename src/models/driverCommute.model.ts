import { BaseModel } from "./BaseModel.js";
import { AppError } from "../utils/AppError.js";
import type {
  CreateDriverCommuteInput,
  UpdateDriverCommuteInput,
} from "../schemas/driverCommute.schema.js";

export interface DriverCommute {
  id: string;
  userId: string;
  startAddress: string;
  startLat: number;
  startLng: number;
  endAddress: string;
  endLat: number;
  endLng: number;
  departureTime: string;
  recurrenceDays: number[];
  capacity: number;
  isActive: boolean;
  distanceMeters: number | null;
  durationSeconds: number | null;
  // The road as an encoded polyline; null until it's known.
  routeLine: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// The driving route between a commute's start and end, saved when it is created or moved and kept fresh by
// refreshCommuteRoutes. Clients never see when it was saved or the area it covers.
export interface CommuteRoute extends Pick<
  DriverCommute,
  "distanceMeters" | "durationSeconds" | "routeLine"
> {
  routeSavedAt: Date | null;
  routeSouth: number;
  routeWest: number;
  routeNorth: number;
  routeEast: number;
}

class DriverCommuteModel extends BaseModel<DriverCommute> {
  protected readonly tableName = "driverCommutes";
  protected readonly excludedColumns = [
    "routeSavedAt",
    "routeSouth",
    "routeWest",
    "routeNorth",
    "routeEast",
  ];

  // pg returns numeric columns as strings; clients get the numbers they sent.
  protected sanitize(row: DriverCommute): DriverCommute {
    return {
      ...super.sanitize(row),
      startLat: Number(row.startLat),
      startLng: Number(row.startLng),
      endLat: Number(row.endLat),
      endLng: Number(row.endLng),
    };
  }

  createCommute(input: CreateDriverCommuteInput, userId: string, route: CommuteRoute) {
    return this.insert({ ...input, ...route, userId } as unknown as Partial<DriverCommute>);
  }

  // route is only passed when the start or end moved.
  updateCommute(id: string, input: UpdateDriverCommuteInput, route: Partial<CommuteRoute> = {}) {
    return this.updateById(id, {
      ...input,
      ...route,
      updatedAt: new Date(),
    } as unknown as Partial<DriverCommute>);
  }

  // Active commutes whose road was never fetched (or last tried before triedBefore), or was saved before savedBefore.
  async needingRoute(
    criteria: { userId?: string },
    due: { savedBefore: Date; triedBefore: Date; limit: number },
  ) {
    const { savedBefore, triedBefore, limit } = due;
    const rows: DriverCommute[] = await this.table
      .where({ ...criteria, isActive: true })
      .where((old) =>
        old
          .whereNull("routeSavedAt")
          .orWhere("routeSavedAt", "<", savedBefore)
          .orWhere((missing) =>
            missing.whereNull("routeLine").where("routeSavedAt", "<", triedBefore),
          ),
      )
      .orderBy("routeSavedAt", "asc", "first")
      .limit(limit);
    return rows.map((row) => this.sanitize(row));
  }

  // Only while the commute still runs between the points the route was fetched for.
  async saveRoute(commute: DriverCommute, route: Partial<CommuteRoute>): Promise<void> {
    const { id, startLat, startLng, endLat, endLng } = commute;
    await this.table.where({ id, startLat, startLng, endLat, endLng }).update(route);
  }

  async dropRoutesSavedBefore(criteria: { userId?: string }, savedBefore: Date): Promise<void> {
    await this.table
      .where(criteria)
      .where("routeSavedAt", "<", savedBefore)
      .whereNotNull("routeLine")
      .update({ routeLine: null });
  }

  // Trips reference their commute (ON DELETE RESTRICT), so a commute that was ever booked stays; the database
  // refusing it is the check, so there's no window between a trip count and the delete.
  async deleteCommute(id: string) {
    try {
      return await this.deleteById(id);
    } catch (err) {
      const code = (err as { code?: string; constraint?: string }).code;
      const constraint = (err as { code?: string; constraint?: string }).constraint;
      // FK violation (code 23503) or constraint name check
      if (code === "23503" || constraint?.includes("trips")) {
        throw AppError.conflict("This commute has trips: pause it instead of deleting it");
      }
      throw err;
    }
  }

  // No userId lists every driver's commutes.
  async list(criteria: { userId?: string } = {}) {
    const rows = await this.table.where(criteria).orderBy("createdAt", "desc");
    return rows.map((row: DriverCommute) => this.sanitize(row));
  }
}

export const driverCommuteModel = new DriverCommuteModel();

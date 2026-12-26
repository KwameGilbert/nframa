import db from "../database/knex.js";
import { BaseModel } from "./BaseModel.js";

interface StuckMoneyCheck {
  // A transaction's or payout's id.
  targetId: string;
  // When it was first tried.
  createdAt: Date;
  // Null while the gateway can't be reached and it's tried again.
  doneAt: Date | null;
}

// Payments and withdrawals that were open for days and had their last check (alertAboutStuckMoney).
class StuckMoneyCheckModel extends BaseModel<StuckMoneyCheck> {
  protected readonly tableName = "stuckMoneyChecks";
  protected readonly primaryKey = "targetId";

  async markDone(targetId: string): Promise<void> {
    const doneAt = new Date();
    await this.table.insert({ targetId, doneAt }).onConflict("targetId").merge({ doneAt });
  }

  // Notes that a last check failed. Returns when the first one did.
  async markTried(targetId: string): Promise<Date> {
    await this.table.insert({ targetId }).onConflict("targetId").ignore();
    return (await this.findById(targetId))!.createdAt;
  }

  // For a query on `table`: the ids whose last check isn't done.
  notChecked(table: "transactions" | "payouts") {
    return db.raw(
      `NOT EXISTS (SELECT 1 FROM "stuckMoneyChecks" WHERE "targetId" = ?? AND "doneAt" IS NOT NULL)`,
      [`${table}.id`],
    );
  }
}

export const stuckMoneyCheckModel = new StuckMoneyCheckModel();

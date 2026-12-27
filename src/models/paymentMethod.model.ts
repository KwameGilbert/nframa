import type { Knex } from "knex";
import { randomUUID } from "node:crypto";
import db from "../database/knex.js";
import { AppError } from "../utils/AppError.js";
import { BaseModel } from "./BaseModel.js";
import { payoutMethodModel } from "./payoutMethod.model.js";
import type {
  AdminListPaymentMethodsQuery,
  PaymentMethodType,
  VerificationStatus,
} from "../schemas/paymentMethod.schema.js";

export interface PaymentMethod {
  id: string;
  userId: string;
  userRole: "rider" | "driver";
  type: PaymentMethodType;
  displayName: string;
  // The full details as saved. Never returned as-is: the controller masks them.
  metadata: Record<string, unknown>;
  isVerified: boolean;
  verificationStatus: VerificationStatus;
  verificationCompletedAt: Date | null;
  // Who the gateway says the account belongs to. Staff only, never shown to the person who saved it.
  registeredName: string | null;
  // Verified because that name matches theirs, not by staff.
  verifiedByName: boolean;
  isActive: boolean;
  isPrimary: boolean;
  createdAt: Date;
  updatedAt: Date;
}

interface NewPaymentMethod {
  userId: string;
  userRole: PaymentMethod["userRole"];
  type: PaymentMethodType;
  identifier: string;
  displayName: string;
  metadata: Record<string, unknown>;
}

class PaymentMethodModel extends BaseModel<PaymentMethod> {
  protected readonly tableName = "paymentMethods";
  // The provider's token (attached when charging is integrated) and the duplicate-check key stay internal.
  protected readonly excludedColumns = ["tokenizedReference", "identifier", "provider"];

  // Verified as it's saved, and primary if the person has none. Payment method checks are off: with them on, it started
  // pending and setVerification did both.
  async createMethod(input: NewPaymentMethod): Promise<PaymentMethod> {
    try {
      return await db.transaction(async (trx) => {
        await this.lockOwner(trx, input.userId);
        const [row] = await trx(this.tableName)
          .insert({
            ...input,
            id: randomUUID(),
            metadata: JSON.stringify(input.metadata),
            verificationStatus: "verified",
            isVerified: true,
            verificationCompletedAt: new Date(),
            isPrimary: !(await this.hasPrimary(trx, input.userId)),
          })
          .returning("*");
        return this.sanitize(row);
      });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        throw AppError.conflict("You have already saved this payment method");
      }
      this.handleDbError(err);
    }
  }

  async findOwned(id: string, userId: string): Promise<PaymentMethod | undefined> {
    const row = await this.table.where({ id, userId, isActive: true }).first();
    return row && this.sanitize(row);
  }

  async findActive(id: string): Promise<PaymentMethod | undefined> {
    const row = await this.table.where({ id, isActive: true }).first();
    return row && this.sanitize(row);
  }

  async listByUser(userId: string, verified?: boolean): Promise<PaymentMethod[]> {
    const rows = await this.table
      .where({ userId, isActive: true })
      .modify((query) => {
        if (verified !== undefined) query.where({ isVerified: verified });
      })
      .orderBy([
        { column: "isPrimary", order: "desc" },
        { column: "createdAt", order: "desc" },
      ]);
    return rows.map((row: PaymentMethod) => this.sanitize(row));
  }

  async adminList({
    userId,
    userRole,
    verificationStatus,
    page,
    limit,
  }: AdminListPaymentMethodsQuery) {
    const matching = () =>
      this.table.where({ isActive: true }).modify((query) => {
        if (userId) query.where({ userId });
        if (userRole) query.where({ userRole });
        if (verificationStatus) query.where({ verificationStatus });
      });

    const [counted, rows] = await Promise.all([
      matching().first(db.raw("count(*)::int as total")) as Promise<{ total: number }>,
      matching()
        .orderBy([
          { column: "createdAt", order: "desc" },
          { column: "id", order: "desc" },
        ])
        .limit(limit)
        .offset((page - 1) * limit) as Promise<PaymentMethod[]>,
    ]);

    return { totalItems: counted.total, items: rows.map((row) => this.sanitize(row)) };
  }

  async rename(id: string, displayName: string): Promise<PaymentMethod | undefined> {
    const [row] = await this.table
      .where({ id })
      .update({ displayName, updatedAt: new Date() })
      .returning("*");
    return row && this.sanitize(row);
  }

  // One change of primary at a time per person, or two at once could both pick one and the unique index refuse the
  // second.
  private lockOwner(trx: Knex.Transaction, userId: string | Knex.QueryBuilder) {
    return trx("users").where("id", userId).forNoKeyUpdate().first("id");
  }

  private async hasPrimary(trx: Knex.Transaction, userId: string): Promise<boolean> {
    return !!(await trx(this.tableName)
      .where({ userId, isPrimary: true, isActive: true })
      .first("id"));
  }

  async setPrimary(id: string, userId: string): Promise<PaymentMethod | undefined> {
    try {
      return await db.transaction(async (trx) => {
        await this.lockOwner(trx, userId);
        await trx(this.tableName).where({ userId, isPrimary: true }).update({ isPrimary: false });
        const [row] = await trx(this.tableName)
          .where({ id, userId, isActive: true })
          .update({ isPrimary: true, updatedAt: new Date() })
          .returning("*");
        return row && this.sanitize(row);
      });
    } catch (err) {
      this.handleDbError(err);
    }
  }

  async setRegisteredName(id: string, registeredName: string): Promise<PaymentMethod | undefined> {
    const [row] = await this.table.where({ id }).update({ registeredName }).returning("*");
    return row && this.sanitize(row);
  }

  // Nothing in the API calls this while payment method checks are off.
  // Only a verified method can be primary: losing verification drops it, and the first one to be verified
  // becomes primary if the person has none. byName never overrules staff: it only applies while the method waits for
  // them, and not if they rejected the same account before (see deactivate).
  async setVerification(
    id: string,
    status: VerificationStatus,
    { byName = false } = {},
  ): Promise<PaymentMethod | undefined> {
    try {
      return await db.transaction(async (trx) => {
        const verified = status === "verified";
        await this.lockOwner(trx, trx(this.tableName).where({ id }).select("userId"));
        const [row] = await trx(this.tableName)
          .where({ id, isActive: true })
          .modify((query) => {
            if (!byName) return;
            query.where({ verificationStatus: "pending" }).whereNotExists(
              trx(`${this.tableName} as rejected`)
                .where({ "rejected.verificationStatus": "failed", "rejected.isActive": false })
                .whereRaw("?? = ??", ["rejected.userId", `${this.tableName}.userId`])
                .whereRaw("?? = ??", ["rejected.identifier", `${this.tableName}.identifier`]),
            );
          })
          .update({
            verificationStatus: status,
            isVerified: verified,
            verifiedByName: verified && byName,
            verificationCompletedAt: verified ? new Date() : null,
            ...(verified ? {} : { isPrimary: false }),
            updatedAt: new Date(),
          })
          .returning("*");
        if (!row) return undefined;

        if (verified && !row.isPrimary && !(await this.hasPrimary(trx, row.userId))) {
          row.isPrimary = true;
          await trx(this.tableName).where({ id }).update({ isPrimary: true });
        }
        return this.sanitize(row);
      });
    } catch (err) {
      this.handleDbError(err);
    }
  }

  // Not used while payment method checks are off.
  // Soft delete: the row stays, so that an account staff rejected isn't verified by its name when saved again. A payout method built on it goes with it.
  async deactivate(id: string): Promise<PaymentMethod | undefined> {
    return db.transaction(async (trx) => {
      const removed: { driverUserId: string }[] = await trx("payoutMethods")
        .where({ paymentMethodId: id })
        .del()
        .returning("driverUserId");
      const [row] = await trx(this.tableName)
        .where({ id, isActive: true })
        .update({ isActive: false, isPrimary: false, updatedAt: new Date() })
        .returning("*");

      for (const { driverUserId } of removed) {
        await payoutMethodModel.ensurePrimary(trx, driverUserId);
      }
      return row && this.sanitize(row);
    });
  }

  // Hard delete of an active method. A payout method built on it goes with it (and its driver gets a new primary).
  async remove(id: string): Promise<PaymentMethod | undefined> {
    return db.transaction(async (trx) => {
      const removed: { driverUserId: string }[] = await trx("payoutMethods")
        .where({ paymentMethodId: id })
        .del()
        .returning("driverUserId");
      const [row] = await trx(this.tableName).where({ id, isActive: true }).del().returning("*");

      for (const { driverUserId } of removed) {
        await payoutMethodModel.ensurePrimary(trx, driverUserId);
      }
      return row && this.sanitize(row);
    });
  }
}

export const paymentMethodModel = new PaymentMethodModel();

import db from "../database/knex.js";
import { BaseModel } from "./BaseModel.js";
import type {
  ListTransactionsQuery,
  TransactionDirection,
  TransactionStatus,
  TransactionType,
} from "../schemas/wallet.schema.js";

export interface Transaction {
  id: string;
  // null only on platform rows (account "platform"): the platform's fee for a trip.
  userId: string | null;
  account: "user" | "platform";
  type: TransactionType;
  direction: TransactionDirection;
  amount: number;
  currency: string;
  status: TransactionStatus;
  provider: string | null;
  providerReference: string | null;
  tripId: string | null;
  balanceAfter: number | null;
  // When a held driver credit (earning or tip) is released into the balance; null on everything else.
  availableAt: Date | null;
  // Who made an admin change, and why. Both null on everything else.
  actorId: string | null;
  note: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
}

// A top-up that pays for trips: the money lands in the wallet and is held for these trips straight away.
export interface TripPaymentMetadata {
  tripIds: string[];
}

// The trips a transaction pays for; empty for an ordinary top-up.
export function paidTripIds(transaction: Transaction): string[] {
  return (transaction.metadata as Partial<TripPaymentMetadata> | null)?.tripIds ?? [];
}

// pg returns numeric columns as strings; clients get numbers.
export function toTransaction(row: Transaction): Transaction {
  return {
    ...row,
    amount: Number(row.amount),
    balanceAfter: row.balanceAfter === null ? null : Number(row.balanceAfter),
  };
}

// Reads and pending top-ups only. Anything that changes a balance goes through walletModel.
class TransactionModel extends BaseModel<Transaction> {
  protected readonly tableName = "transactions";

  protected sanitize(row: Transaction): Transaction {
    return toTransaction(row);
  }

  createPendingTopUp(input: {
    userId: string;
    amount: number;
    provider: string;
    providerReference: string;
    // Set when it pays for trips directly (see tripPayment.service).
    metadata?: TripPaymentMetadata;
  }) {
    return this.insert({
      ...input,
      metadata: input.metadata ? { ...input.metadata } : null,
      type: "topup",
      direction: "credit",
      status: "pending",
    });
  }

  findByReference(providerReference: string) {
    return this.findOne({ providerReference });
  }

  // Only a pending transaction can fail, so a late failure never undoes one that already succeeded.
  async markFailed(id: string, failureReason: string): Promise<Transaction | undefined> {
    const [row] = await this.table
      .where({ id, status: "pending" })
      .update({
        status: "failed",
        metadata: db.raw(`coalesce("metadata", '{}'::jsonb) || ?::jsonb`, [
          JSON.stringify({ failureReason }),
        ]),
        updatedAt: new Date(),
      })
      .returning("*");
    return row && this.sanitize(row);
  }

  // Every ledger row a trip produced (rider charges, driver payout, ...), oldest first.
  async listForTrip(tripId: string) {
    const rows: Transaction[] = await this.table.where({ tripId }).orderBy([
      { column: "createdAt", order: "asc" },
      { column: "id", order: "asc" },
    ]);
    return rows.map(toTransaction);
  }

  async listForUser(userId: string, { page, limit, type, status }: ListTransactionsQuery) {
    const filtered = () =>
      this.table.where({ userId, ...(type && { type }), ...(status && { status }) });

    const [count, rows] = await Promise.all([
      filtered().first(db.raw("count(*)::int as total")) as Promise<{ total: number }>,
      filtered()
        .orderBy([
          { column: "createdAt", order: "desc" },
          { column: "id", order: "desc" },
        ])
        .limit(limit)
        .offset((page - 1) * limit) as Promise<Transaction[]>,
    ]);

    return { items: rows.map(toTransaction), total: count.total };
  }
}

export const transactionModel = new TransactionModel();

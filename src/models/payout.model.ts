import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import db from "../database/knex.js";
import { AppError } from "../utils/AppError.js";
import { transition } from "../utils/transition.js";
import { BaseModel } from "./BaseModel.js";
import { stuckMoneyCheckModel } from "./stuckMoneyCheck.model.js";
import { walletModel } from "./wallet.model.js";
import type { ListPayoutsQuery, PayoutStatus } from "../schemas/payout.schema.js";

// The account a payout goes to, copied from the payment method when it's asked for. details holds full numbers: only
// ever shown through maskedDetails.
export interface PayoutDestination {
  type: "mobile_money" | "bank_account";
  displayName: string;
  // Who the account belongs to, as given to the gateway.
  name: string;
  details: Record<string, unknown>;
}

export interface Payout {
  id: string;
  userId: string;
  // Drivers' payouts only.
  payoutMethodId: string | null;
  paymentMethodId: string | null;
  destination: PayoutDestination | null;
  // What left the wallet; the person receives amount - fee.
  amount: number;
  fee: number;
  status: PayoutStatus;
  transactionId: string;
  provider: string | null;
  providerReference: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  note: string | null;
  // The gateway's own words, for staff only.
  failureReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// The gateway a payout is handed to and our reference for it. Stored before the gateway is called, so a transfer can
// always be looked up again.
export interface PayoutSending {
  provider: string;
  providerReference: string;
}

export interface NewPayout {
  userId: string;
  payoutMethodId?: string;
  paymentMethodId: string;
  destination: PayoutDestination;
  amount: number;
  fee: number;
  // Set to send it without staff, as long as the person's payouts of the last 24 hours stay within limit.
  auto?: { limit: number; sending: PayoutSending };
}

const ALREADY_OPEN = "You already have a payout waiting to be paid";

class PayoutModel extends BaseModel<Payout> {
  protected readonly tableName = "payouts";

  protected sanitize(row: Payout): Payout {
    return { ...row, amount: Number(row.amount), fee: Number(row.fee) };
  }

  // Takes the amount out of the balance at once (a pending payout debit), so it can't be spent or requested twice
  // while it's being paid. Due held credits are released first, so they count towards it. Returns it approved when it
  // may be sent right away, pending when it waits for staff.
  async request({ userId, amount, auto, destination, ...fields }: NewPayout): Promise<Payout> {
    await walletModel.releaseDueEarnings(userId);
    try {
      return await db.transaction(async (trx) => {
        // Payout row before the wallet, like every payout change: one being cancelled or settled right now is waited
        // for here, not under the wallet lock it needs.
        const open = await trx("payouts")
          .where({ userId })
          .whereIn("status", ["pending", "approved"])
          .forUpdate()
          .first("id");
        if (open) throw AppError.conflict(ALREADY_OPEN);

        const { transaction } = await walletModel.move(trx, {
          userId,
          delta: { balance: -amount },
          requireActive: true,
          row: {
            type: "payout",
            direction: "debit",
            amount,
            status: "pending",
            metadata: {
              payoutMethodId: fields.payoutMethodId,
              paymentMethodId: fields.paymentMethodId,
              fee: fields.fee,
            },
          },
        });
        // Under the wallet lock, so simultaneous requests can't each count without the other.
        const sendNow = auto && (await this.sentToday(trx, userId)) + amount <= auto.limit;
        const [payout] = await trx("payouts")
          .insert({
            ...fields,
            id: randomUUID(),
            userId,
            amount,
            destination: JSON.stringify(destination),
            transactionId: transaction.id,
            ...(sendNow && { ...auto.sending, status: "approved", decidedAt: new Date() }),
          })
          .returning("*");
        return this.sanitize(payout);
      });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        throw AppError.conflict(ALREADY_OPEN);
      }
      // The payout or payment method was deleted while the payout was being requested.
      if ((err as { code?: string }).code === "23503") {
        throw AppError.conflict("This payout method no longer exists");
      }
      throw err;
    }
  }

  // What the person has been paid, or is being paid, in the last 24 hours.
  private async sentToday(trx: Knex.Transaction, userId: string): Promise<number> {
    const row = await trx("payouts")
      .where({ userId })
      .whereIn("status", ["approved", "paid"])
      .whereRaw(`"createdAt" > now() - interval '24 hours'`)
      .first(trx.raw(`coalesce(sum("amount"), 0)::float8 as total`));
    return (row as unknown as { total: number }).total;
  }

  // Fails a payout's debit and puts the amount, fee included, back in the balance.
  private async giveBack(trx: Knex.Transaction, payout: Payout): Promise<void> {
    await walletModel.move(trx, {
      userId: payout.userId,
      delta: { balance: Number(payout.amount) },
      row: { id: payout.transactionId, status: "failed" },
    });
  }

  // Ends a payout nobody has acted on yet, giving the amount back in the same move. The payout row is locked before
  // the wallet, the order every payout change uses.
  private endPending(
    criteria: { id: string; userId?: string },
    status: "cancelled" | "rejected",
    fields: Partial<Payout> = {},
  ): Promise<Payout | undefined> {
    return db.transaction(async (trx) => {
      const locked = await trx("payouts").where(criteria).forUpdate().first();
      if (!locked) return undefined;
      const payout = await transition<Payout>(
        trx,
        "payouts",
        criteria.id,
        ["pending"],
        status,
        fields,
      );
      await this.giveBack(trx, payout);
      return this.sanitize(payout);
    });
  }

  cancel(id: string, userId: string): Promise<Payout | undefined> {
    return this.endPending({ id, userId }, "cancelled");
  }

  reject(id: string, decidedBy: string, note: string): Promise<Payout | undefined> {
    return this.endPending({ id }, "rejected", { decidedBy, decidedAt: new Date(), note });
  }

  // Claims a waiting payout for sending: of two admins approving at once, one gets it and the other a 409.
  async approve(
    id: string,
    decidedBy: string,
    sending: PayoutSending,
  ): Promise<Payout | undefined> {
    return db.transaction(async (trx) => {
      const locked: Payout | undefined = await trx("payouts").where({ id }).forUpdate().first();
      if (!locked) return undefined;
      const payout = await transition<Payout>(trx, "payouts", id, ["pending"], "approved", {
        ...sending,
        decidedBy,
        decidedAt: new Date(),
      });
      if (!payout.destination) {
        throw AppError.conflict("The account for this payout was removed: reject it instead");
      }
      const method = await trx("paymentMethods")
        .where({ id: payout.paymentMethodId })
        .first("verificationStatus");
      if (method?.verificationStatus === "failed") {
        throw AppError.conflict("Staff rejected this account: reject the payout instead");
      }
      const wallet = await trx("wallets").where({ userId: payout.userId }).first("status");
      if (wallet?.status === "frozen") throw AppError.locked("This wallet is frozen");
      return this.sanitize(payout);
    });
  }

  // Records how a payout that was sent went. Safe to call any number of times: only the call that changes it returns
  // changed. A paid one can still fail (the bank sent the money back): its debit has settled by then and the ledger is
  // append-only, so the amount comes back as its own credit.
  async settle(
    id: string,
    result: { status: "paid" } | { status: "failed"; note: string; failureReason: string },
    { evenIfPaid = true } = {},
  ): Promise<{ payout: Payout; changed: boolean }> {
    return db.transaction(async (trx) => {
      const locked: Payout = await trx("payouts").where({ id }).forUpdate().first();
      const { status, ...fields } = result;
      const from = locked.status;
      if (from !== "approved" && !(evenIfPaid && from === "paid" && status === "failed")) {
        return { payout: this.sanitize(locked), changed: false };
      }

      const payout = await transition<Payout>(trx, "payouts", id, [from], status, fields);
      if (status === "paid") {
        await walletModel.move(trx, {
          userId: payout.userId,
          row: { id: payout.transactionId, status: "success" },
        });
      } else if (from === "approved") {
        await this.giveBack(trx, payout);
      } else {
        await walletModel.move(trx, {
          userId: payout.userId,
          delta: { balance: Number(payout.amount) },
          row: {
            type: "adjustmentCredit",
            direction: "credit",
            amount: Number(payout.amount),
            status: "success",
            note: "A withdrawal was returned",
            metadata: { payoutId: payout.id },
          },
        });
      }
      return { payout: this.sanitize(payout), changed: true };
    });
  }

  async findByReference(providerReference: string): Promise<Payout | undefined> {
    const row = await this.table.where({ providerReference }).first();
    return row && this.sanitize(row);
  }

  // Handed to a gateway before `before`, with no result yet. Oldest first.
  async listUnsettled(
    before: Date,
    { userId, notStuckChecked }: { userId?: string; notStuckChecked?: boolean } = {},
  ): Promise<Payout[]> {
    const rows: Payout[] = await this.table
      .where({ status: "approved", ...(userId && { userId }) })
      .modify((query) => {
        if (notStuckChecked) query.whereRaw(stuckMoneyCheckModel.notChecked("payouts"));
      })
      .whereNotNull("providerReference")
      .where("decidedAt", "<", before)
      .orderBy("decidedAt");
    return rows.map((row) => this.sanitize(row));
  }

  async listByUser(userId: string, { status, page, limit }: ListPayoutsQuery) {
    const matching = () =>
      this.table.where({ userId }).modify((query) => {
        if (status) query.where({ status });
      });

    const [counted, rows] = await Promise.all([
      matching().first(db.raw("count(*)::int as total")) as Promise<{ total: number }>,
      matching()
        .select("*")
        .orderBy([
          { column: "createdAt", order: "desc" },
          { column: "id", order: "desc" },
        ])
        .limit(limit)
        .offset((page - 1) * limit) as Promise<Payout[]>,
    ]);

    return { totalItems: counted.total, items: rows.map((row) => this.sanitize(row)) };
  }
}

export const payoutModel = new PayoutModel();

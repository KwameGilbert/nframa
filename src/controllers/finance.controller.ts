import type { Request, Response } from "express";
import {
  getFinanceOverview as buildOverview,
  getFinanceTransaction as findTransaction,
  listFinancePayouts as findPayouts,
  listFinanceTransactions as findTransactions,
  listFinanceWallets as findWallets,
  walletExists,
} from "../services/finance.service.js";
import { logActivity } from "../services/activityLog.service.js";
import { gatewayBalances, moveGatewayMoney } from "../services/gatewayBalance.service.js";
import { AppError } from "../utils/AppError.js";
import { sendCreated, sendSuccess } from "../utils/response.js";
import type {
  ListFinancePayoutsQuery,
  ListFinanceTransactionsQuery,
  ListFinanceWalletsQuery,
  ListWalletTransactionsQuery,
  MoveGatewayMoneyInput,
} from "../schemas/finance.schema.js";

export async function getFinanceOverview(_req: Request, res: Response) {
  sendSuccess(res, "Finance overview retrieved successfully", await buildOverview());
}

export async function listFinanceTransactions(req: Request, res: Response) {
  const query = req.validated.query as ListFinanceTransactionsQuery;
  sendSuccess(res, "Transactions retrieved successfully", await findTransactions(query));
}

export async function getFinanceTransaction(req: Request, res: Response) {
  const { id } = req.validated.params as { id: string };
  const transaction = await findTransaction(id);
  if (!transaction) {
    throw AppError.notFound(`Transaction not found: ${id}`);
  }
  sendSuccess(res, "Transaction retrieved successfully", transaction);
}

export async function listFinanceWallets(req: Request, res: Response) {
  const query = req.validated.query as ListFinanceWalletsQuery;
  sendSuccess(res, "Wallets retrieved successfully", await findWallets(query));
}

export async function listWalletTransactions(req: Request, res: Response) {
  const { userId } = req.validated.params as { userId: string };
  const query = req.validated.query as ListWalletTransactionsQuery;
  if (!(await walletExists(userId))) {
    throw AppError.notFound(`Wallet not found for user: ${userId}`);
  }
  sendSuccess(
    res,
    "Transactions retrieved successfully",
    await findTransactions({ ...query, userId }),
  );
}

export async function listFinancePayouts(req: Request, res: Response) {
  const query = req.validated.query as ListFinancePayoutsQuery;
  sendSuccess(res, "Payouts retrieved successfully", await findPayouts(query));
}

export async function getGatewayBalances(_req: Request, res: Response) {
  sendSuccess(res, "Gateway balances retrieved successfully", await gatewayBalances());
}

export async function moveMoneyForWithdrawals(req: Request, res: Response) {
  const { amount } = req.validated.body as MoveGatewayMoneyInput;
  const { label, unclear, ...transfer } = await moveGatewayMoney(amount);

  // Recorded even without a clear answer: the money may have moved.
  logActivity(req, {
    module: "payouts",
    targetType: "gatewayTransfer",
    action: "finance.move_gateway_money",
    description: `Moved GHS ${amount.toFixed(2)} at ${label} to pay withdrawals from (${transfer.status})`,
    targetId: transfer.reference,
    after: transfer,
  });
  if (unclear) {
    throw Object.assign(
      AppError.badGateway(
        `${label} gave no clear answer. Look at both balances before trying again: the money may have moved`,
      ),
      { cause: unclear },
    );
  }
  sendCreated(res, "Money moved successfully", transfer);
}

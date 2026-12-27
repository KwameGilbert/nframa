import { settingModel } from "../models/setting.model.js";
import { AppError } from "../utils/AppError.js";
import { newReference } from "../utils/code.js";
import { toPesewas } from "../utils/money.js";
import { activePaymentProvider } from "./payment.service.js";

// Our own money at the payment gateway in use. Some keep what payments bring in apart from what withdrawals are paid
// from, so the second can run dry while the first is full.

export async function gatewayBalances() {
  const { name, provider } = activePaymentProvider();
  const about = { provider: name, label: provider.label };
  if (!provider.getBalances) return { ...about, balances: null };

  const [balances, lowLimit] = await Promise.all([
    provider.getBalances().catch((err: unknown) => {
      throw Object.assign(
        AppError.badGateway(`Couldn't read the balances at ${provider.label}, try again`),
        { cause: err },
      );
    }),
    settingModel.getValue("finance.lowGatewayBalance"),
  ]);
  const forWithdrawals = balances.forWithdrawalsPesewas / 100;
  return {
    ...about,
    balances: {
      collected: balances.collectedPesewas / 100,
      forWithdrawals,
      lowLimit,
      isLow: forWithdrawals < lowLimit,
    },
  };
}

// Moves collected money to where withdrawals are paid from. Asked once, never repeated by itself: unclear is set when
// no clear answer came, since the money may have moved.
export async function moveGatewayMoney(amount: number) {
  const { provider } = activePaymentProvider();
  const { label } = provider;
  if (!provider.moveToWithdrawals) {
    throw AppError.conflict(`${label} keeps everything in one balance: there's nothing to move`);
  }
  const reference = newReference("nfm");
  let check;
  try {
    check = await provider.moveToWithdrawals({ reference, amountPesewas: toPesewas(amount) });
  } catch (err) {
    return { label, reference, amount, status: "unknown", unclear: err };
  }
  if (check.status === "failed") {
    throw AppError.conflict(`${label} refused to move the money. ${check.reason}`);
  }
  return { label, reference, amount, status: check.status, unclear: undefined };
}

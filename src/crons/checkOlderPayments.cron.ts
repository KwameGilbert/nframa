import { constants } from "../config/constants/index.js";
import { checkPendingPayments } from "../controllers/wallet.controller.js";
import { defineCron } from "./defineCron.js";

// The same as checkRecentPayments, less often, for payments up to two days old: the payer can still finish one.
export const checkOlderPaymentsCron = defineCron({
  name: "checkOlderPayments",
  schedule: constants.schedules.CRON_SCHEDULES.CHECK_OLDER_PAYMENTS,
  run: () =>
    checkPendingPayments("checkOlderPayments", {
      olderThanMs: constants.schedules.PAYMENT_OLDER_AFTER_MS,
      youngerThanMs: constants.schedules.PAYMENT_STUCK_AFTER_MS,
    }),
});

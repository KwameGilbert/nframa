import { constants } from "../config/constants/index.js";
import { checkPendingPayments } from "../controllers/wallet.controller.js";
import { defineCron } from "./defineCron.js";

// Top-ups and trip payments whose webhook never came: asks the gateway, then credits the wallet and confirms the trips.
export const checkRecentPaymentsCron = defineCron({
  name: "checkRecentPayments",
  schedule: constants.schedules.CRON_SCHEDULES.CHECK_RECENT_PAYMENTS,
  run: () =>
    checkPendingPayments("checkRecentPayments", {
      olderThanMs: constants.schedules.PAYMENT_CHECK_AFTER_MS,
      youngerThanMs: constants.schedules.PAYMENT_OLDER_AFTER_MS,
    }),
});

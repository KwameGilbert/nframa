import { constants } from "../config/constants/index.js";
import { checkSentPayouts } from "../controllers/wallet.controller.js";
import { defineCron } from "./defineCron.js";

// Withdrawals sent to a gateway with no result yet: marks them paid, or gives the money back.
export const checkSentWithdrawalsCron = defineCron({
  name: "checkSentWithdrawals",
  schedule: constants.schedules.CRON_SCHEDULES.CHECK_SENT_WITHDRAWALS,
  run: () => checkSentPayouts("checkSentWithdrawals"),
});

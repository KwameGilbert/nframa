import { constants } from "../config/constants/index.js";
import { walletModel } from "../models/wallet.model.js";
import { defineCron } from "./defineCron.js";

// Moves driver earnings and tips whose hold has ended from pendingBalance into balance.
export const releaseDueEarningsCron = defineCron({
  name: "releaseDueEarnings",
  schedule: constants.schedules.CRON_SCHEDULES.RELEASE_DUE_EARNINGS,
  run: async () => ({ released: await walletModel.releaseDueEarnings() }),
});

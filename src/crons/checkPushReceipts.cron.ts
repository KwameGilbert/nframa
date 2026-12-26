import { constants } from "../config/constants/index.js";
import { fetchAndProcessReceipts } from "../services/pushReceipts.service.js";
import { defineCron } from "./defineCron.js";

// Asks Expo whether sent pushes arrived, and removes devices that are gone.
export const checkPushReceiptsCron = defineCron({
  name: "checkPushReceipts",
  schedule: constants.schedules.CRON_SCHEDULES.CHECK_PUSH_RECEIPTS,
  run: fetchAndProcessReceipts,
});

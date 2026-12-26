import { constants } from "../config/constants/index.js";
import { alertAboutStuckMoney } from "../controllers/wallet.controller.js";
import { defineCron } from "./defineCron.js";

// Payments and withdrawals still unclear after days: checks each a last time, then tells staff once.
export const alertAboutStuckMoneyCron = defineCron({
  name: "alertAboutStuckMoney",
  schedule: constants.schedules.CRON_SCHEDULES.ALERT_ABOUT_STUCK_MONEY,
  run: () => alertAboutStuckMoney("alertAboutStuckMoney"),
});

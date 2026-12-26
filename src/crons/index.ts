import { alertAboutStuckMoneyCron } from "./alertAboutStuckMoney.cron.js";
import { checkOlderPaymentsCron } from "./checkOlderPayments.cron.js";
import { checkPushReceiptsCron } from "./checkPushReceipts.cron.js";
import { checkRecentPaymentsCron } from "./checkRecentPayments.cron.js";
import { checkSentWithdrawalsCron } from "./checkSentWithdrawals.cron.js";
import type { CronJob } from "./defineCron.js";
import { expireTripRequestsCron } from "./expireTripRequests.cron.js";
import { refreshCommuteRoutesCron } from "./refreshCommuteRoutes.cron.js";
import { releaseDueEarningsCron } from "./releaseDueEarnings.cron.js";

// Every background job. A new one gets its own file here, made with defineCron, and is added to this list.
export const CRON_JOBS: CronJob[] = [
  checkRecentPaymentsCron,
  checkOlderPaymentsCron,
  checkSentWithdrawalsCron,
  alertAboutStuckMoneyCron,
  releaseDueEarningsCron,
  expireTripRequestsCron,
  checkPushReceiptsCron,
  refreshCommuteRoutesCron,
];

export function findCronJob(name: string): CronJob | undefined {
  return CRON_JOBS.find((job) => job.name === name);
}

import { constants } from "../config/constants/index.js";
import { createLogger } from "../config/logger.js";
import { tripModel } from "../models/trip.model.js";
import { walletModel } from "../models/wallet.model.js";
import { recheckPayouts } from "./payout.service.js";

const logger = createLogger("app");

// Moves driver earnings and tips whose hold has ended from pendingBalance into balance.
async function releaseDue(): Promise<void> {
  try {
    const released = await walletModel.releaseDueEarnings();
    if (released > 0) logger.info({ released }, "Released held driver credits");
  } catch (err) {
    logger.warn({ err }, "Error in earnings release sweep");
  }
}

// Expires requests nobody answered, which gives a paid one's money back to the rider without waiting for a read.
async function expireRequests(): Promise<void> {
  try {
    await tripModel.expireStale();
  } catch (err) {
    logger.warn({ err }, "Error in trip request expiry sweep");
  }
}

async function recheckSentPayouts(): Promise<void> {
  try {
    await recheckPayouts();
  } catch (err) {
    logger.warn({ err }, "Error in payout sweep");
  }
}

// Runs at startup, then every 10 minutes. A held credit is released at most one interval after its availableAt;
// GET /wallet's nextReleaseAt says when it's due, not when the sweep picks it up.
export function startEarningsReleaseSweep(): void {
  const run = () => {
    void releaseDue();
    void expireRequests();
    void recheckSentPayouts();
  };
  run();
  setInterval(run, constants.schedules.EARNINGS_SWEEP_EVERY_MS);
}

import type { Request } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { constants } from "../config/constants/index.js";
import { AppError } from "../utils/AppError.js";

// Counters live in memory: they reset on restart and aren't shared between instances —
// move to a shared store (e.g. Redis) before running more than one instance.

type KeyFn = (req: Request) => string | undefined;

const byIp: KeyFn = (req) => ipKeyGenerator(req.ip ?? "");

// Email for email requests, full phone number for phone requests — the same key OTP codes use.
// Reads req.validated, so these limiters must come after validate() (emails are lowercased by then).
const byIdentifier: KeyFn = (req) => {
  const body = req.validated.body as Record<string, unknown> | undefined;
  if (typeof body?.email === "string") {
    return body.email;
  }
  if (typeof body?.phoneCountryCode === "string" && typeof body.phoneNumber === "string") {
    return `${body.phoneCountryCode}${body.phoneNumber}`;
  }
  return undefined;
};

// Must come after authenticate().
const byUser: KeyFn = (req) => req.auth?.id;

function limitBy(key: KeyFn, limit: number, { failuresOnly = false } = {}) {
  return rateLimit({
    windowMs: constants.rateLimits.WINDOW_MS,
    limit,
    skipSuccessfulRequests: failuresOnly,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    skip: (req) => key(req) === undefined,
    keyGenerator: (req) => key(req) ?? "",
    handler: (_req, _res, next) => {
      next(AppError.tooManyRequests());
    },
  });
}

// Coarse flood guard shared by every credential endpoint. Kept generous because mobile carriers put many
// users behind one IP (CGNAT); the per-account limits below are what actually stop code/password guessing.
export const authIpLimit = limitBy(byIp, 100);
export const refreshIpLimit = limitBy(byIp, 300);
// Every check runs a query. Probes and monitors ask about once a minute or less, so only a flood reaches this.
export const healthIpLimit = limitBy(byIp, 1000);

// Only failed attempts count, so normal use never hits these.
export const loginLimit = limitBy(byIdentifier, 10, { failuresOnly: true });
export const otpVerifyLimit = limitBy(byIdentifier, 10, { failuresOnly: true });
export const passwordResetLimit = limitBy(byIdentifier, 10, { failuresOnly: true });
export const passwordChangeLimit = limitBy(byUser, 5, { failuresOnly: true });

// Every request counts — each top-up start or check calls the payment gateway. While the rider approves a prompt on their
// phone, the app checks every few seconds.
export const walletPaymentLimit = limitBy(byUser, 60);
export const walletPaymentCheckLimit = limitBy(byUser, 200);

// Per account. Each start opens a payment at the gateway; the app may check one several times until it clears.
export const tripPaymentLimit = limitBy(byUser, 30);
export const tripPaymentCheckLimit = limitBy(byUser, 200);

// Every request counts — each one sends an SMS or email.
export const otpSendLimit = limitBy(byIdentifier, 5);
export const passwordForgotLimit = limitBy(byIdentifier, 5);

// Per account. Every trip request counts: each one reaches a driver. Browsing and listing only read the
// database, so their limit is just a flood guard.
export const tripRequestLimit = limitBy(byUser, 30);
export const tripBrowseLimit = limitBy(byUser, 300);
// Per IP, checked before the token is, like payoutIpLimit.
export const tripQuoteIpLimit = limitBy(byIp, 1000);
// Per account. The app asks for a price each time the rider moves a stop on the map; it only reads the database.
export const tripQuoteLimit = limitBy(byUser, 300);
// Drivers answering requests and reading their manifests: a flood guard, well above a busy morning's use.
export const tripActionLimit = limitBy(byUser, 120);
// Riders' apps share their location every few seconds while waiting on the day of a trip.
export const tripLocationLimit = limitBy(byUser, 300);
// Per account. An SOS is one button and must never be refused to someone in danger, so this is only a flood guard.
export const sosLimit = limitBy(byUser, 60);
// Every scan counts, so a driver can't guess boarding codes.
export const tripBoardLimit = limitBy(byUser, 60);
// Per account. Filing a report uploads images, so this keeps one account from filling the storage.
export const reportLimit = limitBy(byUser, 20);
// Per account. The apps register their push token on every launch and sign-in: a flood guard well above that.
export const deviceLimit = limitBy(byUser, 60);
// Per account. Reading and clearing one's own inbox only touches the database.
export const notificationLimit = limitBy(byUser, 300);
// Per account. Reading support categories, tickets and messages only touches the database: a flood guard.
export const supportBrowseLimit = limitBy(byUser, 300);
// Per account. Opening a ticket can upload files; nobody needs more than a handful in 15 minutes.
export const supportTicketLimit = limitBy(byUser, 10);
// Per account. Chat messages (which can carry files), resolving and rating: well above a busy conversation.
export const supportMessageLimit = limitBy(byUser, 120);
// Per IP, checked before the token is, on routes that move money or call the gateway. Generous for the same reason as
// authIpLimit: many users can share one IP.
export const payoutIpLimit = limitBy(byIp, 1000);
// Per IP, checked before the token is, like payoutIpLimit. The ways to pay and the bank list: a flood guard.
export const paymentListIpLimit = limitBy(byIp, 1000);
// Per account. Well above realistic use. Saved accounts can be anybody's while payment method checks are off, so this
// also slows down collecting strangers' numbers. With them on, each one is looked up at the gateway.
export const paymentMethodSaveLimit = limitBy(byUser, 20);
// Per account. Staff reading the balances at the gateway, or moving money between them: each one calls it.
export const gatewayBalanceLimit = limitBy(byUser, 60);
// Per account. Requesting or cancelling a payout touches the wallet/ledger: a tight guard above realistic use.
export const payoutLimit = limitBy(byUser, 20);
// Per account. Reading withdrawals (the app refreshes them while one is being sent) and staff deciding on payouts.
export const payoutBrowseLimit = limitBy(byUser, 200);
// Per account. The admin overview only reads the database: a flood guard for a page that runs several queries.
export const overviewLimit = limitBy(byUser, 120);
// Per account. Listing document types (the driver app reads it on every upload screen) and the admin edits to
// them: a flood guard well above both.
export const documentTypeLimit = limitBy(byUser, 300);

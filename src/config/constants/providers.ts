// The outside services' fixed addresses, limits and codes. Their keys are settings, read from the environment.
import { SECOND_MS } from "./time.js";

export const GOOGLE = {
  DIRECTIONS_URL: "https://maps.googleapis.com/maps/api/directions/json",
  TIMEOUT_MS: 5 * SECOND_MS,
} as const;

export const PAYSTACK = {
  BASE_URL: "https://api.paystack.co",
  TIMEOUT_MS: 10 * SECOND_MS,
} as const;

// Paystack's code for each mobile money network we take.
export const PAYSTACK_NETWORK_CODES: Record<string, string> = {
  mtn: "MTN",
  vodafone: "VOD",
  airteltigo: "ATL",
};

// Hubtel: https://developers.hubtel.com/docs
export const HUBTEL = {
  // Each service has its own address, https://<service>.hubtel.com, and the same name under the sandbox's.
  SANDBOX_URL: "https://developers.hubtel.com/sandbox/v1",
  SERVICES: {
    CHECKOUT: "payproxyapi",
    PROMPT: "rmp",
    PAYMENT_STATUS: "api-txnstatus",
    PAYOUT: "smp",
    PAYOUT_STATUS: "smrsc",
    NAMES: "rnv",
    BALANCES: "trnf",
  },
  TIMEOUT_MS: 10 * SECOND_MS,
  DONE_CODE: "0000",
  PENDING_CODE: "0001",
  FAILED_CODE: "2001",
  VALIDATION_CODE: "4000",
  // What a name lookup answers for an account it doesn't know: 2001, 3000 or 4000.
  UNKNOWN_NAME_CODES: ["2001", "3000", "4000"] as string[],
  // Certain refusals: nothing was charged or sent. 5000 isn't one, as Hubtel doesn't say what it means for the money.
  REFUSED_CODES: ["2001", "3050", "4000", "4030", "4070", "4075", "4101", "4103"] as string[],
  // The names it has for the networks we take: Telecel (once Vodafone) and AirtelTigo (once Tigo) kept their old ones.
  NETWORK_CHANNELS: { mtn: "mtn-gh", vodafone: "vodafone-gh", airteltigo: "tigo-gh" } as Record<
    string,
    string
  >,
  // Special characters are refused.
  PAYMENT_DESCRIPTION: "Nframa payment",
  // How many refused payments are kept in mind at once, so forged callbacks can't fill the memory.
  REFUSALS_REMEMBERED: 1000,
} as const;

export const ARKESEL = {
  SEND_URL: "https://sms.arkesel.com/api/v2/sms/send",
  BALANCE_URL: "https://sms.arkesel.com/api/v2/clients/balance-details",
} as const;

// SMSOnlineGH v5 REST API: https://dev.smsonlinegh.com/docs/v5/http/rest/index.html
export const SMSONLINEGH = {
  SEND_URL: "https://api.smsonlinegh.com/v5/message/sms/send",
  BALANCE_URL: "https://api.smsonlinegh.com/v5/account/balance",
  HANDSHAKE_OK: 0,
  GSM_TEXT: 0,
} as const;

// Expo's limit on pushes per request.
export const EXPO_BATCH = 100;

// Every upload lives under this Cloudinary folder, regardless of caller: the account isn't dedicated to this app, so
// this keeps Nframa's files namespaced away from anything else in it.
export const CLOUDINARY_FOLDER = "nframa";

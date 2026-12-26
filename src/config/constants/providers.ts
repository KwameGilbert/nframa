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

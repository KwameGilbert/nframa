import type { PaymentMethod } from "../models/paymentMethod.model.js";
import type { User } from "../models/user.model.js";
import type { PaymentMethodType } from "../schemas/paymentMethod.schema.js";

// The number the person signs in with, proven by a code: no need for staff to check it.
export function isOwnNumber(method: PaymentMethod, user: User): boolean {
  return (
    method.type === "mobile_money" &&
    user.isPhoneVerified &&
    !!user.phoneCountryCode &&
    !!user.phoneNumber &&
    method.metadata.phoneNumber === `${user.phoneCountryCode}${user.phoneNumber}`
  );
}

// Mobile money works on Ghana numbers only.
export const isGhanaNumber = (phoneNumber: unknown) => /^\+233\d{9}$/.test(String(phoneNumber));

export const mask = (value: unknown) => `****${String(value).slice(-4)}`;

// A payment method's details as anyone may see them: numbers cut to their last four digits.
export function maskedDetails(type: PaymentMethodType, m: Record<string, unknown>) {
  switch (type) {
    case "card":
      return {
        brand: m.brand,
        lastFourDigits: m.lastFourDigits,
        expiryMonth: m.expiryMonth,
        expiryYear: m.expiryYear,
      };
    case "mobile_money":
      return { network: m.network, phoneNumber: mask(m.phoneNumber) };
    case "bank_account":
      return {
        bankCode: m.bankCode,
        bankName: m.bankName,
        accountName: m.accountName,
        accountNumber: mask(m.accountNumber),
      };
  }
}

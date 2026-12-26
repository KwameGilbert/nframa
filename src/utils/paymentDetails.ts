import type { PaymentMethodType } from "../schemas/paymentMethod.schema.js";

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

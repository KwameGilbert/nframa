import { paymentMethodModel, type PaymentMethod } from "../../src/models/paymentMethod.model.js";

// What staff could decide while payment method checks were on. No route does it now, but methods they rejected exist.
export async function setVerification(id: string, status: PaymentMethod["verificationStatus"]) {
  const updated = await paymentMethodModel.setVerification(id, status);
  if (!updated) throw new Error(`No active payment method ${id}`);
  return updated;
}

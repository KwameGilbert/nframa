import { api } from "./api.js";
import * as hubtel from "./hubtel.js";
import * as paystack from "./paystack.js";

// The two gateways' imitations behind one set of controls, for the scenarios that must go the same on both
// (gatewayScenarios.ts).
export interface TestGateway {
  name: "paystack" | "hubtel";
  label: string;
  // What the gateway will say about a payment.
  setPayment(
    reference: string,
    status: "paid" | "unpaid" | "reversed",
    amountPesewas?: number,
  ): void;
  // How money sent to this Ghana number (541234567) or bank account goes.
  planTransfer(
    account: string,
    kind: "phone" | "bank",
    plan: "success" | "pending" | "refused" | "lostAnswer" | "neverArrived",
  ): void;
  setTransfer(reference: string, status: "success" | "failed" | "pending"): void;
  // Pesewas sent, and how often it was asked to send them.
  transfer(reference: string): { amountPesewas: number; calls: number } | undefined;
  callback(reference: string, about: "payment" | "transfer"): ReturnType<typeof api.post>;
}

export const paystackGateway: TestGateway = {
  name: "paystack",
  label: "Paystack",
  setPayment(reference, status, amountPesewas) {
    paystack.forcePaystackResult(reference, {
      status: { paid: "success", unpaid: "abandoned", reversed: "reversed" }[status],
      ...(amountPesewas && { amountPesewas }),
    });
  },
  planTransfer(account, kind, plan) {
    paystack.planTransfer(kind === "phone" ? `0${account}` : account, plan);
  },
  setTransfer: paystack.setTransferStatus,
  transfer(reference) {
    const sent = paystack.paystackTransfer(reference);
    return sent && { amountPesewas: sent.amount, calls: sent.calls };
  },
  callback(reference, about) {
    const event = about === "payment" ? "charge.success" : "transfer.success";
    const body = JSON.stringify({ event, data: { reference } });
    return api
      .post("/webhooks/paystack")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", paystack.signPaystack(body))
      .send(body);
  },
};

export const hubtelGateway: TestGateway = {
  name: "hubtel",
  label: "Hubtel",
  setPayment(reference, status, amountPesewas) {
    hubtel.setHubtelPayment(reference, {
      status: ({ paid: "Paid", unpaid: "Unpaid", reversed: "Refunded" } as const)[status],
      ...(amountPesewas && { amount: amountPesewas / 100 }),
    });
  },
  planTransfer(account, kind, plan) {
    const plans = { success: "done", pending: "accepted" } as const;
    hubtel.planHubtel(
      kind === "phone" ? `233${account}` : account,
      plans[plan as keyof typeof plans] ?? plan,
    );
  },
  setTransfer: hubtel.setHubtelPayout,
  transfer(reference) {
    const sent = hubtel.hubtelPayout(reference);
    return sent && { amountPesewas: Math.round(Number(sent.body.Amount) * 100), calls: sent.calls };
  },
  callback: (reference) => api.post("/webhooks/hubtel").send(hubtel.hubtelCallback(reference)),
};

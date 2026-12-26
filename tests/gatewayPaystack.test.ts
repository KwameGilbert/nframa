import { expect, it } from "vitest";
import { transactionModel } from "../src/models/transaction.model.js";
import { hubtelProvider } from "../src/services/hubtel.service.js";
import { newReference } from "../src/utils/code.js";
import { balanceOf, gatewayScenarios, payment } from "./helpers/gatewayScenarios.js";
import { hubtelGateway, paystackGateway } from "./helpers/gateways.js";
import { bookingRider } from "./helpers/trips.js";

gatewayScenarios(paystackGateway);

it("a payment started on Hubtel still settles there after a switch to Paystack", async () => {
  const rider = await bookingRider(0);
  const reference = newReference("nf");
  await transactionModel.createPendingTopUp({
    userId: rider.userId,
    amount: 10,
    provider: "hubtel",
    providerReference: reference,
  });
  await hubtelProvider.startPayment({
    reference,
    amountPesewas: 1000,
    payer: { userId: rider.userId, email: null },
    method: "page",
  });

  await paystackGateway.callback(reference, "payment");
  expect((await payment(reference)).status).toBe("pending");
  await hubtelGateway.callback(reference, "payment");
  expect(await balanceOf(rider)).toBe(10);
});

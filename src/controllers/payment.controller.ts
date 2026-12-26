import type { Request, Response } from "express";
import { payableBanks, paymentOptions } from "../services/payment.service.js";
import { sendSuccess } from "../utils/response.js";

export async function listPaymentOptions(_req: Request, res: Response) {
  sendSuccess(res, "Payment options retrieved successfully", { items: paymentOptions() });
}

export async function listBanks(_req: Request, res: Response) {
  sendSuccess(res, "Banks retrieved successfully", {
    items: payableBanks().map(({ code, name }) => ({ code, name })),
  });
}

const RETURN_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Nframa</title>
    <style>
      body { font-family: system-ui, sans-serif; text-align: center; margin: 20vh 24px 0; }
    </style>
  </head>
  <body>
    <h1>You can go back to Nframa</h1>
    <p>If you paid, the app shows it in a moment.</p>
  </body>
</html>
`;

// Where a gateway's page sends the payer afterwards, paid or not. It says nothing about the payment: anyone can open it.
export function showPaymentReturn(_req: Request, res: Response) {
  res.type("html").send(RETURN_PAGE);
}

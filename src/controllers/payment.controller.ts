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

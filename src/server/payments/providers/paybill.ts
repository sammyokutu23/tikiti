import type { PaymentProvider } from "../types";

/**
 * Manual Paybill payments (MPESA_PROVIDER=paybill): the customer pays a Paybill
 * from their own M-Pesa menu and submits the M-Pesa code; an admin checks it
 * against the account statement before tickets are issued (see ../paybill.ts).
 * Works with any Paybill, including a bank's, and needs no Safaricom API.
 */
export type PaybillConfig = { number: string; account: string; name: string | null };

export function paybillConfigStatus(source: NodeJS.ProcessEnv = process.env): { ok: true; config: PaybillConfig } | { ok: false; error: string } {
  const number = source.PAYBILL_NUMBER?.trim() ?? "";
  const account = source.PAYBILL_ACCOUNT_NUMBER?.trim() ?? "";
  const missing = [!number && "PAYBILL_NUMBER", !account && "PAYBILL_ACCOUNT_NUMBER"].filter(Boolean);
  if (missing.length) return { ok: false, error: `Missing configuration: ${missing.join(", ")}` };
  if (!/^\d{5,7}$/.test(number)) return { ok: false, error: "PAYBILL_NUMBER must be 5 to 7 digits" };
  if (!/^[A-Za-z0-9 #-]{1,30}$/.test(account)) return { ok: false, error: "PAYBILL_ACCOUNT_NUMBER has unexpected characters" };
  return { ok: true, config: { number, account, name: source.PAYBILL_NAME?.trim() || null } };
}

export const paybillProvider: PaymentProvider = {
  name: "paybill",
  get isLive() {
    return paybillConfigStatus().ok;
  },
  /** No refund API: an admin sends the money back and records the transaction. */
  async refund() {
    return { status: "manual", providerReference: "" };
  },
};

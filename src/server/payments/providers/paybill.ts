import { eq } from "drizzle-orm";
import { db, type Tx } from "@/db";
import { platformSettings, type User } from "@/db/schema";
import { UserError } from "@/lib/errors";
import { audit } from "../../audit";
import type { PaymentProvider } from "../types";

/**
 * Manual Paybill payments (MPESA_PROVIDER=paybill): the customer pays a Paybill
 * from their own M-Pesa menu and submits the M-Pesa code; an admin checks it
 * against the account statement before tickets are issued (see ../paybill.ts).
 * Works with any Paybill, including a bank's, and needs no Safaricom API.
 */
export type PaybillConfig = { number: string; account: string; name: string | null };
export type PaybillStatus = { ok: true; config: PaybillConfig } | { ok: false; error: string };

const KEY = "paybill";

function validate(raw: { number?: unknown; account?: unknown; name?: unknown }): PaybillStatus {
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const [number, account, name] = [text(raw.number), text(raw.account), text(raw.name)];
  if (!number || !account) return { ok: false, error: "Enter the Paybill number and account number." };
  if (!/^\d{5,7}$/.test(number)) return { ok: false, error: "The Paybill number must be 5 to 7 digits." };
  if (!/^[A-Za-z0-9 #-]{1,30}$/.test(account)) return { ok: false, error: "The account number can only have letters, numbers, spaces, # and -." };
  return { ok: true, config: { number, account, name: name.slice(0, 60) || null } };
}

/** Details saved by an admin at /admin/paybill win over the PAYBILL_* variables; the two are never mixed. */
export async function paybillConfigStatus(): Promise<PaybillStatus> {
  const [row] = await db.select().from(platformSettings).where(eq(platformSettings.key, KEY));
  if (row) return validate((row.value ?? {}) as object);
  return validate({ number: process.env.PAYBILL_NUMBER, account: process.env.PAYBILL_ACCOUNT_NUMBER, name: process.env.PAYBILL_NAME });
}

export async function setPaybillConfig(input: { number: string; account: string; name: string }, admin: Pick<User, "id">): Promise<PaybillConfig> {
  const next = validate(input);
  if (!next.ok) throw new UserError(next.error);
  const previous = await paybillConfigStatus();
  await db.transaction(async (tx: Tx) => {
    await tx
      .insert(platformSettings)
      .values({ key: KEY, value: next.config, updatedBy: admin.id })
      .onConflictDoUpdate({ target: platformSettings.key, set: { value: next.config, updatedBy: admin.id, updatedAt: new Date() } });
    // Where customers' money goes: always leave a trail.
    await audit(tx, { actorUserId: admin.id, action: "settings.paybill_changed", entityType: "settings", entityId: KEY, metadata: { previous: previous.ok ? previous.config : null, next: next.config } });
  });
  return next.config;
}

export const paybillProvider: PaymentProvider = {
  name: "paybill",
  isLive: true,
  /** No refund API: an admin sends the money back and records the transaction. */
  async refund() {
    return { status: "manual", providerReference: "" };
  },
};

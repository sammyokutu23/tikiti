/** Manual Paybill payments: the customer submits an M-Pesa code, an admin verifies it. */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { auditLogs, bookings, emailDeliveries, paymentTransactions, refunds, tickets, ticketTypes, users } from "@/db/schema";
import { env } from "@/lib/env";
import { expireStaleBookings } from "@/server/bookings/lifecycle";
import { bookingPaymentView } from "@/server/bookings/payment-view";
import "@/server/jobs/handlers";
import { processDueJobs } from "@/server/jobs/queue";
import { checkoutPaymentModes } from "@/server/payments/options";
import { adminPaybillPayments, approvePaybillPayment, countOpenPaybillClaims, extractMpesaCode, openPaybillClaim, rejectPaybillPayment, submitPaybillCode } from "@/server/payments/paybill";
import { paybillConfigStatus, setPaybillConfig } from "@/server/payments/providers/paybill";
import { checkout, customerEmails, makeEvent, makeOrganizer, makeUser, resetDb } from "./helpers";

const CODE = "SJK3H7QX2P";
const CODE2 = "TLI4AB12CD";

async function setup(capacity = 10) {
  const { organizer } = await makeOrganizer();
  const { event, ticketTypes: [tt] } = await makeEvent(organizer.id, [{ name: "Regular", priceKes: 1000, capacity }]);
  const admin = await makeUser("admin");
  return { event, tt, admin, book: (qty = 1) => checkout(event.id, [[tt.id, qty]]) };
}
const reload = async (id: string) => (await db.select().from(bookings).where(eq(bookings.id, id)))[0];
const issued = (id: string) => db.$count(tickets, eq(tickets.bookingId, id));
const claim = async (id: string) => (await openPaybillClaim(id))!.id;
const lapse = async (id: string) => {
  await db.update(bookings).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(bookings.id, id));
  await expireStaleBookings();
};

beforeEach(async () => {
  await resetDb();
  Object.assign(process.env, { MPESA_PROVIDER: "paybill", PAYBILL_NUMBER: "123456", PAYBILL_ACCOUNT_NUMBER: "0099887766" });
});
afterEach(() => {
  process.env.MPESA_PROVIDER = "mock";
  delete process.env.PAYBILL_NUMBER;
  delete process.env.PAYBILL_ACCOUNT_NUMBER;
});

describe("M-Pesa code parsing", () => {
  it("accepts a code or a whole M-Pesa message", () => {
    expect(extractMpesaCode(" sjk3h7qx2p ")).toBe(CODE);
    expect(extractMpesaCode("SJK3 H7QX 2P")).toBe(CODE);
    expect(extractMpesaCode("SJK3H7QX2P Confirmed. Ksh1,000.00 sent to EQUITY for account 0099887766 on 18/12/26 at 9:55 AM. Contact 0712345678")).toBe(CODE);
  });
  it("rejects text, phone numbers and wrong lengths", () => {
    for (const bad of ["", "paid", "0712345678", "I have paid already thanks", "SJK3H7QX2", "SJK3H7QX2PZ"]) expect(extractMpesaCode(bad)).toBeNull();
  });
});

describe("configuration", () => {
  it("turns the simulated card off, so nobody gets tickets without paying", async () => {
    expect(process.env.CARD_PROVIDER).toBe("mock");
    expect(env.cardProvider).toBe("disabled");
    expect(await checkoutPaymentModes()).toEqual({ mpesa: "manual", card: "unavailable" });
  });
  it("is unavailable until both numbers are set", async () => {
    delete process.env.PAYBILL_ACCOUNT_NUMBER;
    expect((await checkoutPaymentModes()).mpesa).toBe("unavailable");
    const { book } = await setup();
    await expect(submitPaybillCode((await book()).id, CODE)).rejects.toThrow(/aren't available/);
  });
});

describe("live site", () => {
  const keys = ["VERCEL_ENV", "MPESA_PROVIDER", "DARAJA_ENV", "PAYBILL_NUMBER", "PAYBILL_ACCOUNT_NUMBER"] as const;
  afterEach(() => keys.forEach((k) => delete process.env[k]));

  it("takes Paybill payments instead of sandbox prompts or simulated payments", async () => {
    process.env.VERCEL_ENV = "production";
    for (const [provider, daraja] of [["daraja", "sandbox"], ["daraja", ""], ["mock", ""]]) {
      Object.assign(process.env, { MPESA_PROVIDER: provider, DARAJA_ENV: daraja });
      expect(env.mpesaProvider).toBe("paybill");
      expect(await checkoutPaymentModes()).toEqual({ mpesa: "manual", card: "unavailable" });
    }
  });
  it("uses the details an admin saved, without mixing them with the environment's", async () => {
    const admin = await makeUser("admin");
    await setPaybillConfig({ number: " 654321 ", account: "0011223344", name: "" }, admin);
    expect(await paybillConfigStatus()).toEqual({ ok: true, config: { number: "654321", account: "0011223344", name: null } });
    await expect(setPaybillConfig({ number: "12", account: "0011223344", name: "" }, admin)).rejects.toThrow(/5 to 7 digits/);
    await expect(setPaybillConfig({ number: "654321", account: "", name: "" }, admin)).rejects.toThrow(/Enter the Paybill/);
    const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, "settings.paybill_changed"));
    expect(log).toMatchObject({ actorUserId: admin.id, metadata: { previous: { number: "123456" }, next: { number: "654321" } } });
  });
  it("switches to Daraja once it's in production, and leaves other environments alone", () => {
    Object.assign(process.env, { VERCEL_ENV: "production", MPESA_PROVIDER: "daraja", DARAJA_ENV: "production" });
    expect(env.mpesaProvider).toBe("daraja");
    Object.assign(process.env, { VERCEL_ENV: "preview", DARAJA_ENV: "sandbox" });
    expect(env.mpesaProvider).toBe("daraja");
  });
});

describe("submit and verify", () => {
  it("issues no tickets until an admin approves, then issues them once", async () => {
    const { admin, book } = await setup();
    const b = await book(2);
    await submitPaybillCode(b.id, CODE);
    await submitPaybillCode(b.id, CODE); // double click
    expect(await issued(b.id)).toBe(0);
    expect(await countOpenPaybillClaims()).toBe(1);
    const held = await reload(b.id);
    expect(held.status).toBe("pending");
    expect(held.expiresAt.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    expect((await bookingPaymentView(held)).latestPayment).toMatchObject({ provider: "paybill", status: "pending", code: CODE });

    const id = await claim(b.id);
    expect(await approvePaybillPayment(id, admin.id)).toBe("booking_confirmed");
    await expect(approvePaybillPayment(id, admin.id)).rejects.toThrow(/already succeeded/);
    expect((await reload(b.id)).status).toBe("confirmed");
    expect(await issued(b.id)).toBe(2);
    const [p] = await db.select().from(paymentTransactions).where(eq(paymentTransactions.id, id));
    expect(p).toMatchObject({ status: "succeeded", providerReceipt: CODE, amountMinor: 200_000 });
    expect((await adminPaybillPayments()).decided).toHaveLength(1);
  });

  it("two approvals at once still issue one set of tickets", async () => {
    const { admin, book } = await setup();
    const b = await book();
    await submitPaybillCode(b.id, CODE);
    const id = await claim(b.id);
    await Promise.allSettled([approvePaybillPayment(id, admin.id), approvePaybillPayment(id, admin.id)]);
    expect(await issued(b.id)).toBe(1);
  });

  it("refuses a code used for another booking, while waiting and after approval", async () => {
    const { admin, book } = await setup();
    const [a, b] = [await book(), await book()];
    await submitPaybillCode(a.id, CODE);
    await expect(submitPaybillCode(b.id, CODE)).rejects.toThrow(/already been used/);
    await approvePaybillPayment(await claim(a.id), admin.id);
    await expect(submitPaybillCode(b.id, CODE)).rejects.toThrow(/already been used/);
  });

  it("gives the same code to only one of two simultaneous bookings", async () => {
    const { book } = await setup();
    const [a, b] = [await book(), await book()];
    const r = await Promise.allSettled([submitPaybillCode(a.id, CODE), submitPaybillCode(b.id, CODE)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  });

  it("rejecting tells the customer, frees the code and lets them retry", async () => {
    const { admin, book } = await setup();
    const [stranger, payer] = [await book(), await book()];
    await submitPaybillCode(stranger.id, CODE);
    expect(await rejectPaybillPayment(await claim(stranger.id), admin.id, "The amount doesn't match.")).toBe("payment_failed");
    const after = await reload(stranger.id);
    expect(after.status).toBe("pending");
    expect(after.expiresAt.getTime()).toBeLessThan(Date.now() + 3 * 3600_000);
    expect((await bookingPaymentView(after)).latestPayment).toMatchObject({ status: "failed", code: CODE, failureReason: "The amount doesn't match." });
    expect(await issued(stranger.id)).toBe(0);

    await processDueJobs(10);
    const mail = customerEmails().at(-1)!;
    expect(mail.subject).toMatch(/couldn't confirm/);
    expect(mail.text).toContain("don't pay again");
    expect(mail.text).not.toMatch(/No money was taken/);

    await submitPaybillCode(payer.id, CODE); // the real payer
    await submitPaybillCode(stranger.id, CODE2);
    expect(await countOpenPaybillClaims()).toBe(2);
  });

  it("stops after five codes", async () => {
    const { admin, book } = await setup();
    const b = await book();
    for (let i = 0; i < 5; i++) {
      await submitPaybillCode(b.id, `SJK3H7QX${i}P`);
      await rejectPaybillPayment(await claim(b.id), admin.id, "");
    }
    await expect(submitPaybillCode(b.id, CODE2)).rejects.toThrow(/Too many codes/);
  });
});

describe("paid after the reservation lapsed", () => {
  it("still issues tickets when some are left", async () => {
    const { admin, book, tt } = await setup();
    const b = await book();
    await lapse(b.id);
    expect((await reload(b.id)).status).toBe("expired");
    await submitPaybillCode(b.id, CODE);
    expect(await approvePaybillPayment(await claim(b.id), admin.id)).toBe("late_payment_confirmed");
    expect(await issued(b.id)).toBe(1);
    const [t] = await db.select().from(ticketTypes).where(eq(ticketTypes.id, tt.id));
    expect(t.sold).toBe(1);
  });

  it("records a manual refund when they're sold out", async () => {
    const { admin, book } = await setup(1);
    const late = await book();
    await lapse(late.id);
    const winner = await book();
    await submitPaybillCode(winner.id, CODE2);
    await approvePaybillPayment(await claim(winner.id), admin.id);
    await submitPaybillCode(late.id, CODE);
    expect(await approvePaybillPayment(await claim(late.id), admin.id)).toBe("late_payment_sold_out_refunded");
    await processDueJobs(10);
    expect(await issued(late.id)).toBe(0);
    const [r] = await db.select().from(refunds).where(eq(refunds.bookingId, late.id));
    expect(r).toMatchObject({ status: "manual_required", amountMinor: 100_000 });
  });
});

describe("admin alert", () => {
  it("emails admins who can sign in once per code, and not after the payment was reviewed", async () => {
    const { admin, book } = await setup();
    await makeUser("admin"); // never signed in: no alert
    await db.update(users).set({ clerkUserId: "user_admin" }).where(eq(users.id, admin.id));
    const alerts = () => db.select().from(emailDeliveries).where(eq(emailDeliveries.kind, "admin_payment_code"));

    const first = await book();
    await submitPaybillCode(first.id, CODE);
    await submitPaybillCode(first.id, CODE); // double click
    expect((await alerts()).map((a) => a.toEmail)).toEqual([admin.email]);
    await processDueJobs();
    expect((await alerts())[0]).toMatchObject({ status: "captured", subject: expect.stringContaining(first.reference) });

    const second = await book();
    await submitPaybillCode(second.id, CODE2);
    await approvePaybillPayment(await claim(second.id), admin.id);
    await processDueJobs();
    expect((await alerts()).find((a) => a.bookingId === second.id)?.status).toBe("skipped");
  });
});

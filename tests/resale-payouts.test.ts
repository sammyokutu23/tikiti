import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/db";
import { bookings, jobs, resalePayouts, tickets } from "@/db/schema";
import { randomToken } from "@/lib/crypto";
import { refundBooking } from "@/server/bookings/refunds";
import { b2cConfig, parseB2CResult } from "@/server/payments/providers/daraja/b2c";
import { resetDarajaTokenCache } from "@/server/payments/providers/daraja/client";
import { createResaleCheckout } from "@/server/resale/checkout";
import { createPlatformListing } from "@/server/resale/listings";
import { receivePayoutCallback } from "@/server/resale/payout-callback";
import { disputeResale, markPayoutFailed, refundDisputedResale, releaseDisputedPayout, resendPayout, sendPayout } from "@/server/resale/payouts";
import { beginPayment, buyTickets, makeEvent, makeOrganizer, makeUser, resetDb, sendCallback } from "./helpers";

const TOKEN = "b2ctesttoken_0123456789abcdef";
const B2C_ENV = {
  DARAJA_ENV: "sandbox",
  DARAJA_CONSUMER_KEY: "test-consumer-key",
  DARAJA_CONSUMER_SECRET: "test-consumer-secret",
  DARAJA_SHORTCODE: "174379",
  DARAJA_PASSKEY: "test-passkey",
  DARAJA_CALLBACK_URL: "https://tikosoko.example/api/payments/stk/callback",
  DARAJA_CALLBACK_TOKEN: TOKEN,
  DARAJA_TIMEOUT_MS: "2000",
  DARAJA_B2C_SHORTCODE: "600996",
  DARAJA_B2C_INITIATOR_NAME: "testapi",
  DARAJA_B2C_SECURITY_CREDENTIAL: "encrypted-credential",
} as Record<string, string>;
const env = (over: Record<string, string>) => ({ ...B2C_ENV, ...over }) as unknown as NodeJS.ProcessEnv;

type Reply = { status: number; body: unknown } | "timeout";
const mpesa = {
  b2c: [] as Record<string, unknown>[],
  reply: (): Reply => ({ status: 200, body: { ConversationID: `AG_TEST_${mpesa.b2c.length}`, OriginatorConversationID: String(mpesa.b2c.at(-1)?.OriginatorConversationID), ResponseCode: "0", ResponseDescription: "Accept the service request successfully." } }),
};

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  expect(url.origin).toBe("https://sandbox.safaricom.co.ke");
  if (url.pathname === "/oauth/v1/generate") return Response.json({ access_token: "tok", expires_in: "3599" });
  if (url.pathname !== "/mpesa/b2c/v3/paymentrequest") return Response.json({}, { status: 404 });
  mpesa.b2c.push(JSON.parse(String(init?.body)));
  const r = mpesa.reply();
  if (r === "timeout") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
  return Response.json(r.body, { status: r.status });
}

const saved: Record<string, string | undefined> = {};
function enableB2C() {
  for (const [k, v] of Object.entries(B2C_ENV)) {
    saved[k] ??= process.env[k];
    process.env[k] = v;
  }
}

beforeEach(async () => {
  await resetDb();
  mpesa.b2c = [];
  resetDarajaTokenCache();
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of Object.keys(B2C_ENV)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
    delete saved[k];
  }
});

const defaultReply = mpesa.reply;
beforeEach(() => {
  mpesa.reply = defaultReply;
});

/** A TikoSoko ticket resold and paid for (with B2C still off, so the payout is waiting). */
async function soldTicket(priceKes = 1500) {
  const { organizer } = await makeOrganizer();
  const { event, ticketTypes: [tt] } = await makeEvent(organizer.id, [{ name: "Regular", priceKes: 1000, capacity: 50 }]);
  const seller = await makeUser();
  const original = await buyTickets(event.id, [[tt.id, 1]], { userId: seller.id, email: seller.email });
  const [ticket] = await db.select().from(tickets).where(eq(tickets.bookingId, original.id));
  const listing = await createPlatformListing({ ticketId: ticket.id, priceKes, payoutPhone: "254711000222" }, seller.id);
  const pending = await createResaleCheckout(
    { listingId: listing.id, buyerName: "Brian Otieno", buyerEmail: "brian@example.com", buyerPhone: "254722000111", idempotencyKey: `rk-${randomToken(12)}` },
    null,
  );
  const [b] = await db.select().from(bookings).where(eq(bookings.id, pending.id));
  const pay = await beginPayment(b);
  await sendCallback(pay.providerReference!, "succeeded", pay.amountMinor);
  const [payout] = await db.select().from(resalePayouts).where(eq(resalePayouts.bookingId, b.id));
  return { payout, bookingId: b.id, event };
}

const reload = async (id: string) => (await db.select().from(resalePayouts).where(eq(resalePayouts.id, id)))[0];

function resultBody(p: { b2cOriginatorId: string | null; b2cConversationId: string | null }, code = 0, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    Result: {
      ResultType: 0,
      ResultCode: code,
      ResultDesc: code === 0 ? "The service request is processed successfully." : "The initiator information is invalid.",
      OriginatorConversationID: p.b2cOriginatorId,
      ConversationID: p.b2cConversationId,
      TransactionID: "SJR7XKQ2PL",
      ResultParameters: { ResultParameter: [{ Key: "TransactionAmount", Value: 1500 }, { Key: "ReceiverPartyPublicName", Value: "254711000222 - Jane Doe" }] },
      ...extra,
    },
  });
}

describe("instant resale payouts over M-Pesa B2C", () => {
  it("queues a payout the moment the ticket sells, and waits for an admin when B2C is off", async () => {
    const { payout } = await soldTicket();
    expect(payout.status).toBe("held");
    expect(await db.select().from(jobs).where(eq(jobs.type, "resale.payout"))).toHaveLength(1);
    await sendPayout(payout.id, { isLast: false });
    expect(mpesa.b2c).toHaveLength(0);
    expect((await reload(payout.id)).status).toBe("held");
  });

  it("sends the seller's asking price and marks it paid when M-Pesa confirms", async () => {
    const { payout } = await soldTicket(1500);
    enableB2C();
    await sendPayout(payout.id, { isLast: false });
    expect(mpesa.b2c).toHaveLength(1);
    expect(mpesa.b2c[0]).toMatchObject({ Amount: 1500, PartyA: "600996", PartyB: "254711000222", CommandID: "BusinessPayment", InitiatorName: "testapi" });
    expect(String(mpesa.b2c[0].ResultURL)).toBe(`https://tikosoko.example/api/payments/b2c/result/${TOKEN}`);

    const sending = await reload(payout.id);
    expect(sending.status).toBe("sending");
    expect(sending.b2cConversationId).toBe("AG_TEST_1");

    // A second run (duplicate job) never sends again.
    await sendPayout(payout.id, { isLast: false });
    expect(mpesa.b2c).toHaveLength(1);

    // Wrong token is refused; the real result marks it paid; a resend of the result is harmless.
    expect((await receivePayoutCallback(resultBody(sending), { token: "nope", ip: null, source: "result" })).status).toBe(404);
    expect((await receivePayoutCallback(resultBody(sending), { token: TOKEN, ip: null, source: "result" })).status).toBe(200);
    const paid = await reload(payout.id);
    expect(paid.status).toBe("paid");
    expect(paid.payoutReference).toBe("SJR7XKQ2PL");
    expect(paid.paidBy).toBeNull();
    await receivePayoutCallback(resultBody(sending, 1), { token: TOKEN, ip: null, source: "result" });
    expect((await reload(payout.id)).status).toBe("paid");
  });

  it("marks a payout failed when M-Pesa reports an error, and an admin can send it again", async () => {
    const { payout } = await soldTicket();
    const admin = await makeUser("admin");
    enableB2C();
    await sendPayout(payout.id, { isLast: false });
    await receivePayoutCallback(resultBody(await reload(payout.id), 2001), { token: TOKEN, ip: null, source: "result" });
    const failed = await reload(payout.id);
    expect(failed.status).toBe("failed");
    expect(failed.note).toMatch(/initiator/);

    await resendPayout(payout.id, admin.id);
    const [job] = (await db.select().from(jobs).where(eq(jobs.type, "resale.payout"))).filter((j) => j.status === "pending" && j.attempts === 0);
    await sendPayout(String((job.payload as { payoutId: string }).payoutId), { isLast: false });
    expect(mpesa.b2c).toHaveLength(2);
    expect(mpesa.b2c[1].OriginatorConversationID).not.toBe(mpesa.b2c[0].OriginatorConversationID);
    expect((await reload(payout.id)).payoutAttempts).toBe(2);
  });

  it("retries when M-Pesa is busy, and never resends when the outcome is unknown", async () => {
    const { payout } = await soldTicket();
    const admin = await makeUser("admin");
    enableB2C();
    mpesa.reply = () => ({ status: 503, body: { errorCode: "500.003.02", errorMessage: "System is busy" } });
    await expect(sendPayout(payout.id, { isLast: false })).rejects.toThrow(/busy/);
    expect((await reload(payout.id)).status).toBe("held");

    mpesa.reply = () => "timeout";
    await sendPayout(payout.id, { isLast: false });
    const unsure = await reload(payout.id);
    expect(unsure.status).toBe("sending");
    expect(unsure.note).toMatch(/org portal/);
    await sendPayout(payout.id, { isLast: false });
    expect(mpesa.b2c).toHaveLength(2);

    // The result still finds it by our OriginatorConversationID.
    await receivePayoutCallback(resultBody({ b2cOriginatorId: unsure.b2cOriginatorId, b2cConversationId: null }), { token: TOKEN, ip: null, source: "result" });
    expect((await reload(payout.id)).status).toBe("paid");

    // Admin path for a stuck one: mark not sent, then it can go again.
    const other = await soldTicket();
    mpesa.reply = () => "timeout";
    await sendPayout(other.payout.id, { isLast: false });
    await markPayoutFailed(other.payout.id, admin.id);
    expect((await reload(other.payout.id)).status).toBe("failed");
  });

  it("treats a queue timeout as not sent", async () => {
    const { payout } = await soldTicket();
    enableB2C();
    await sendPayout(payout.id, { isLast: false });
    const p = await reload(payout.id);
    await receivePayoutCallback(resultBody(p, 1, { TransactionID: undefined }), { token: TOKEN, ip: null, source: "timeout" });
    expect((await reload(payout.id)).status).toBe("failed");
  });

  it("pauses an unsent payout when the buyer reports a problem; refunds after payout are TikoSoko's cost", async () => {
    const admin = await makeUser("admin");
    const first = await soldTicket();
    await disputeResale(first.bookingId, "The QR code was rejected at the gate.", null);
    expect((await reload(first.payout.id)).status).toBe("disputed");
    enableB2C();
    await sendPayout(first.payout.id, { isLast: false });
    expect(mpesa.b2c).toHaveLength(0);
    await releaseDisputedPayout(first.payout.id, admin.id, "Gate scanner was down");
    expect((await reload(first.payout.id)).status).toBe("held");
    await sendPayout(first.payout.id, { isLast: false });
    expect(mpesa.b2c).toHaveLength(1);

    // Already paid: the report is recorded without touching the payout, and a refund leaves it paid.
    const second = await soldTicket();
    await sendPayout(second.payout.id, { isLast: false });
    await receivePayoutCallback(resultBody(await reload(second.payout.id)), { token: TOKEN, ip: null, source: "result" });
    await disputeResale(second.bookingId, "The ticket file was a screenshot of someone else's.", null);
    const reported = await reload(second.payout.id);
    expect(reported.status).toBe("paid");
    expect(reported.disputedAt).not.toBeNull();
    await refundDisputedResale(second.payout.id, admin.id, "Fake ticket");
    const after = await reload(second.payout.id);
    expect(after.status).toBe("paid");
    expect(after.disputeResolvedAt).not.toBeNull();
    const [b] = await db.select().from(bookings).where(eq(bookings.id, second.bookingId));
    expect(b.status).toBe("refunded");
    await expect(refundDisputedResale(second.payout.id, admin.id, "again")).rejects.toThrow(/already been decided/);
  });

  it("cancels a payout that hasn't gone out when the buyer is refunded", async () => {
    const admin = await makeUser("admin");
    const { payout, bookingId } = await soldTicket();
    enableB2C();
    mpesa.reply = () => ({ status: 400, body: { errorCode: "400.002.02", errorMessage: "Bad Request - Invalid PartyB" } });
    await sendPayout(payout.id, { isLast: false });
    expect((await reload(payout.id)).status).toBe("failed");
    await db.transaction((tx) => refundBooking(tx, { bookingId, actorUserId: admin.id, reason: "test", returnInventory: false }));
    expect((await reload(payout.id)).status).toBe("cancelled");
  });
});

describe("B2C config and result parsing", () => {
  it("is off without a B2C shortcode and names missing settings", () => {
    expect(b2cConfig(env({ DARAJA_B2C_SHORTCODE: "" }))).toBeNull();
    expect(() => b2cConfig(env({ DARAJA_B2C_INITIATOR_NAME: "" }))).toThrow(/DARAJA_B2C_INITIATOR_NAME/);
    expect(() => b2cConfig(env({ DARAJA_ENV: "production", DARAJA_SHORTCODE: "123456" }))).toThrow(/LIVE_PAYMENTS_ENABLED/);
  });

  it("rejects malformed results and successes without a receipt", () => {
    expect(parseB2CResult("nope").ok).toBe(false);
    expect(parseB2CResult(JSON.stringify({ Result: { ResultCode: 0 } })).ok).toBe(false);
    expect(parseB2CResult(JSON.stringify({ Result: { ResultCode: 0, ConversationID: "AG_1234" } })).ok).toBe(false);
    const ok = parseB2CResult(JSON.stringify({ Result: { ResultCode: 0, ConversationID: "AG_1234", TransactionID: "SJR7XKQ2PL", ResultParameters: { ResultParameter: { Key: "TransactionAmount", Value: 50 } } } }));
    expect(ok.ok && ok.result.amountKes).toBe(50);
  });
});

/**
 * Manual Paybill payments: the customer's M-Pesa code is a claim, never proof.
 *
 *   (code submitted) pending ──admin approves──▶ succeeded → booking confirmed, tickets issued
 *                       └─────admin rejects───▶ failed → customer can submit another code
 *
 * provider_reference holds the claimed code. It is unique, so one code can't be
 * used for two bookings. Rejecting a claim frees the code ("CODE#rejected-…"), so
 * a stranger's wrong claim can't block the person who really paid.
 */
import { and, asc, desc, eq, inArray, ne, or } from "drizzle-orm";
import { db } from "@/db";
import { bookings, events, paymentTransactions } from "@/db/schema";
import { randomToken } from "@/lib/crypto";
import { isUniqueViolation, UserError } from "@/lib/errors";
import { audit } from "../audit";
import { lockBooking } from "../bookings/lifecycle";
import { queueAdminPaymentCodeEmails, queuePaymentFailedEmail } from "../email/notify";
import { paybillConfigStatus } from "./providers/paybill";
import { applyPaymentResult } from "./service";

const PROVIDER = "paybill";
const OPEN = ["pending", "reconciliation_required"] as const;
/** Tickets stay reserved this long while an admin checks the payment. */
export const REVIEW_HOLD_MS = 24 * 3600_000;
/** After a rejection, time to submit the right code before the tickets are released. */
export const RETRY_HOLD_MS = 2 * 3600_000;
const MAX_CLAIMS_PER_BOOKING = 5;

/** Finds the 10-character M-Pesa code in a typed code or a whole pasted M-Pesa message. */
export function extractMpesaCode(input: string): string | null {
  const text = input.toUpperCase().slice(0, 2000);
  // Codes mix letters and digits; phone and account numbers are digits only.
  const isCode = (s: string) => /^[A-Z][A-Z0-9]{9}$/.test(s) && /\d/.test(s);
  return text.match(/[A-Z0-9]+/g)?.find(isCode) ?? (isCode(text.replace(/\s/g, "")) ? text.replace(/\s/g, "") : null);
}

export const claimedCode = (reference: string | null) => reference?.split("#")[0] ?? null;

export async function openPaybillClaim(bookingId: string) {
  const [p] = await db
    .select({ id: paymentTransactions.id })
    .from(paymentTransactions)
    .where(and(eq(paymentTransactions.bookingId, bookingId), eq(paymentTransactions.provider, PROVIDER), inArray(paymentTransactions.status, [...OPEN])));
  return p ?? null;
}

/** Customer: "I've paid, here's my M-Pesa code." Also accepted after the hold lapsed, because the money may already have moved. */
export async function submitPaybillCode(bookingId: string, input: string): Promise<void> {
  if (!(await paybillConfigStatus()).ok) throw new UserError("Paybill payments aren't available right now.");
  const code = extractMpesaCode(input);
  if (!code) throw new UserError("That doesn't look like an M-Pesa code. It has 10 letters and numbers, e.g. SJK3H7QX2P.");

  try {
    await db.transaction(async (tx) => {
      const booking = await lockBooking(tx, bookingId);
      if (!booking || !["pending", "expired", "cancelled"].includes(booking.status) || booking.totalMinor <= 0) {
        throw new UserError("This booking can no longer be paid.");
      }
      const claims = await tx
        .select()
        .from(paymentTransactions)
        .where(and(eq(paymentTransactions.bookingId, booking.id), eq(paymentTransactions.provider, PROVIDER)));
      const open = claims.find((c) => (OPEN as readonly string[]).includes(c.status));
      if (open) {
        if (open.providerReference === code) return; // double click
        throw new UserError("We're already checking a code for this booking.");
      }
      if (claims.length >= MAX_CLAIMS_PER_BOOKING) throw new UserError("Too many codes were tried for this booking. Please contact support.");
      const [used] = await tx
        .select({ id: paymentTransactions.id })
        .from(paymentTransactions)
        .where(or(eq(paymentTransactions.providerReference, code), eq(paymentTransactions.providerReceipt, code)));
      if (used) throw new UserError("This M-Pesa code has already been used for a booking.");

      const now = new Date();
      const [payment] = await tx
        .insert(paymentTransactions)
        .values({
          bookingId: booking.id,
          provider: PROVIDER,
          method: "mpesa",
          status: "pending",
          amountMinor: booking.totalMinor,
          currency: booking.currency,
          providerReference: code,
          idempotencyKey: `paybill_${randomToken(18)}`,
          payerPhone: booking.buyerPhone,
        })
        .returning();
      if (booking.status === "pending") {
        await tx
          .update(bookings)
          .set({ paymentStatus: "pending", expiresAt: new Date(now.getTime() + REVIEW_HOLD_MS), updatedAt: now })
          .where(eq(bookings.id, booking.id));
      }
      await queueAdminPaymentCodeEmails(tx, { paymentId: payment.id, bookingId: booking.id, eventId: booking.eventId });
      await audit(tx, { action: "payment.paybill_code_submitted", entityType: "payment", entityId: payment.id, metadata: { code, amountMinor: booking.totalMinor, bookingStatus: booking.status } });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new UserError("This M-Pesa code has already been used for a booking.");
    throw err;
  }
}

async function openClaim(paymentId: string) {
  const [p] = await db.select().from(paymentTransactions).where(and(eq(paymentTransactions.id, paymentId), eq(paymentTransactions.provider, PROVIDER)));
  if (!p) throw new UserError("Payment not found.");
  if (!(OPEN as readonly string[]).includes(p.status)) throw new UserError(`This payment is already ${p.status}.`);
  return p;
}

/** Admin found the code and the full amount on the statement: issues the tickets, or flags a refund if they're gone. */
export async function approvePaybillPayment(paymentId: string, actorUserId: string): Promise<string> {
  const p = await openClaim(paymentId);
  return applyPaymentResult(p.id, {
    status: "succeeded",
    amountMinor: null,
    receipt: claimedCode(p.providerReference),
    resultDesc: "Confirmed by an admin from the account statement",
    source: "admin",
    actorUserId,
  });
}

/** Admin couldn't match the code: the customer is told why and can submit another. */
export async function rejectPaybillPayment(paymentId: string, actorUserId: string, note: string): Promise<string> {
  const p = await openClaim(paymentId);
  const reason = note.trim().slice(0, 200) || "We couldn't find this M-Pesa code on our statement.";
  const outcome = await applyPaymentResult(p.id, { status: "failed", amountMinor: null, failureReason: reason, source: "admin", actorUserId });
  if (outcome !== "payment_failed") return outcome;
  await db.transaction(async (tx) => {
    await tx
      .update(paymentTransactions)
      .set({ providerReference: `${claimedCode(p.providerReference)}#rejected-${randomToken(6)}` })
      .where(and(eq(paymentTransactions.id, p.id), eq(paymentTransactions.status, "failed")));
    const booking = await lockBooking(tx, p.bookingId);
    if (!booking) return;
    if (booking.status === "pending") {
      await tx.update(bookings).set({ expiresAt: new Date(Date.now() + RETRY_HOLD_MS), updatedAt: new Date() }).where(eq(bookings.id, booking.id));
    }
    // Deduped per payment; this covers bookings whose hold had already lapsed.
    await queuePaymentFailedEmail(tx, { paymentId: p.id, bookingId: booking.id, eventId: booking.eventId, toEmail: booking.buyerEmail, reason });
  });
  return outcome;
}

export function countOpenPaybillClaims() {
  return db.$count(paymentTransactions, and(eq(paymentTransactions.provider, PROVIDER), inArray(paymentTransactions.status, [...OPEN])));
}

export async function adminPaybillPayments() {
  const rows = () =>
    db
      .select({ p: paymentTransactions, booking: bookings, eventTitle: events.title, eventStatus: events.status })
      .from(paymentTransactions)
      .innerJoin(bookings, eq(bookings.id, paymentTransactions.bookingId))
      .innerJoin(events, eq(events.id, bookings.eventId));
  const [open, decided] = await Promise.all([
    rows().where(and(eq(paymentTransactions.provider, PROVIDER), inArray(paymentTransactions.status, [...OPEN]))).orderBy(asc(paymentTransactions.createdAt)).limit(200),
    rows().where(and(eq(paymentTransactions.provider, PROVIDER), ne(paymentTransactions.status, "pending"), ne(paymentTransactions.status, "reconciliation_required"))).orderBy(desc(paymentTransactions.updatedAt)).limit(50),
  ]);
  return { open, decided };
}

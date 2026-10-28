/**
 * Seller payouts and buyer reports. A payout goes out on M-Pesa B2C as soon as the
 * ticket sells (job "resale.payout"); the result callback marks it paid or failed.
 * Without B2C configured it waits as "held" for an admin to send it from the org
 * portal and record the receipt.
 *
 * Money must never go out twice: a payout is moved to "sending" (with a fresh
 * OriginatorConversationID) before the request leaves, and only a definite
 * rejection puts it back. Anything uncertain stays "sending" until M-Pesa's
 * result arrives or an admin checks the org portal.
 */
import { and, desc, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { db, type Tx } from "@/db";
import { bookings, events, resaleListings, resalePayouts, users } from "@/db/schema";
import { randomToken } from "@/lib/crypto";
import { UserError } from "@/lib/errors";
import { audit } from "../audit";
import { refundBooking } from "../bookings/refunds";
import { enqueueJob, JobError } from "../jobs/queue";
import { b2cConfig, b2cPayment, type B2CResult } from "../payments/providers/daraja/b2c";
import { DarajaAuthError, DarajaRejectedError, DarajaUncertainError } from "../payments/providers/daraja/client";
import { reportDeadline } from "./policy";

export async function enqueuePayout(tx: Tx, payoutId: string) {
  await enqueueJob(tx, "resale.payout", { payoutId }, { dedupeKey: `resale.payout:${payoutId}:${randomToken(6)}`, maxAttempts: 6 });
}

/**
 * Job: send one payout over M-Pesa B2C. No-op when B2C is off or the payout
 * isn't "held" any more (sent, disputed, cancelled, paid by hand).
 */
export async function sendPayout(payoutId: string, opts: { isLast: boolean }) {
  const cfg = b2cConfig();
  if (!cfg) return;

  const claimed = await db.transaction(async (tx) => {
    const [p] = await tx.select().from(resalePayouts).where(eq(resalePayouts.id, payoutId)).for("update");
    if (!p || p.status !== "held") return null;
    const attempt = p.payoutAttempts + 1;
    const originatorId = `TS${p.id.replace(/-/g, "")}${attempt}`;
    await tx
      .update(resalePayouts)
      .set({ status: "sending", payoutAttempts: attempt, payoutRequestedAt: new Date(), b2cOriginatorId: originatorId, b2cConversationId: null, note: null, updatedAt: new Date() })
      .where(eq(resalePayouts.id, p.id));
    const [l] = await tx.select({ reference: resaleListings.reference }).from(resaleListings).where(eq(resaleListings.id, p.listingId));
    return { p, originatorId, reference: l?.reference ?? "" };
  });
  if (!claimed) return;
  const { p, originatorId, reference } = claimed;

  const set = (values: Partial<typeof resalePayouts.$inferInsert>) =>
    db
      .update(resalePayouts)
      .set({ ...values, updatedAt: new Date() })
      .where(and(eq(resalePayouts.id, p.id), eq(resalePayouts.b2cOriginatorId, originatorId), eq(resalePayouts.status, "sending")));

  try {
    const ok = await b2cPayment(cfg, {
      originatorId,
      amountKes: Math.round(p.amountMinor / 100),
      phone: p.payoutPhone,
      remarks: `TikoSoko resale ${reference}`,
      occasion: reference,
    });
    await set({ b2cConversationId: ok.conversationId });
    await audit(null, { action: "resale.payout_requested", entityType: "resale_payout", entityId: p.id, metadata: { attempt: p.payoutAttempts + 1, conversationId: ok.conversationId } });
  } catch (err) {
    if (err instanceof DarajaRejectedError) {
      // Definitely not sent. Temporary problems (busy, network, token) go back to "held" and retry.
      const temporary = err.busy || err instanceof DarajaAuthError || err.code.startsWith("network_");
      if (temporary && !opts.isLast) {
        await set({ status: "held", b2cOriginatorId: null, note: `Retrying: ${err.message}`.slice(0, 500) });
        throw new JobError(err.message, true, err.busy ? 60_000 : null);
      }
      await set({ status: "failed", note: `M-Pesa refused the payout: ${err.message}`.slice(0, 500) });
      await audit(null, { action: "resale.payout_failed", entityType: "resale_payout", entityId: p.id, metadata: { code: err.code, message: err.message } });
      return;
    }
    if (err instanceof DarajaUncertainError) {
      await set({ note: "M-Pesa didn't answer clearly. Waiting for its result; if nothing arrives within an hour, check the org portal." });
      return;
    }
    // A bug or bad input before anything was sent.
    await set({ status: "failed", note: `Couldn't send: ${(err as Error).message}`.slice(0, 500) });
    throw new JobError((err as Error).message, false);
  }
}

/** Applies a B2C result (or queue timeout) to the payout it belongs to. Duplicates and late results are ignored. */
export async function applyPayoutResult(r: B2CResult, source: "result" | "timeout") {
  return db.transaction(async (tx) => {
    const match = [
      r.originatorConversationId ? eq(resalePayouts.b2cOriginatorId, r.originatorConversationId) : null,
      r.conversationId ? eq(resalePayouts.b2cConversationId, r.conversationId) : null,
    ].filter((c) => c !== null);
    const [p] = await tx.select().from(resalePayouts).where(or(...match)).limit(1).for("update");
    if (!p) return "unknown" as const;
    if (p.status !== "sending") return "ignored" as const;

    if (source === "result" && r.resultCode === "0") {
      await tx
        .update(resalePayouts)
        .set({ status: "paid", paidAt: new Date(), paidBy: null, payoutReference: r.transactionId, note: null, updatedAt: new Date() })
        .where(eq(resalePayouts.id, p.id));
      const amountMismatch = r.amountKes !== null && Math.round(r.amountKes * 100) !== p.amountMinor;
      await audit(tx, {
        action: amountMismatch ? "resale.payout_paid_amount_mismatch" : "resale.payout_paid",
        entityType: "resale_payout",
        entityId: p.id,
        metadata: { receipt: r.transactionId, amountMinor: p.amountMinor, reportedKes: r.amountKes, receiver: r.receiverName, via: "b2c" },
      });
      return "paid" as const;
    }

    const note =
      source === "timeout"
        ? "M-Pesa timed out before sending. Check the org portal before sending again."
        : `M-Pesa couldn't send it: ${r.resultDesc || `result ${r.resultCode}`}`;
    await tx.update(resalePayouts).set({ status: "failed", note: note.slice(0, 500), updatedAt: new Date() }).where(eq(resalePayouts.id, p.id));
    await audit(tx, { action: "resale.payout_failed", entityType: "resale_payout", entityId: p.id, metadata: { source, resultCode: r.resultCode, resultDesc: r.resultDesc } });
    return "failed" as const;
  });
}

/** Admin: send a held or failed payout (again) over M-Pesa B2C. */
export async function resendPayout(payoutId: string, adminId: string) {
  if (!b2cConfig()) throw new UserError("Automatic M-Pesa payouts aren't set up. Send it from the org portal and record the receipt.");
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(resalePayouts).where(eq(resalePayouts.id, payoutId)).for("update");
    if (!p || (p.status !== "held" && p.status !== "failed")) throw new UserError("Only waiting or failed payouts can be sent.");
    if (p.disputedAt && !p.disputeResolvedAt) throw new UserError("The buyer reported a problem. Decide the report first.");
    await tx.update(resalePayouts).set({ status: "held", note: null, updatedAt: new Date() }).where(eq(resalePayouts.id, p.id));
    await enqueuePayout(tx, p.id);
    await audit(tx, { actorUserId: adminId, action: "resale.payout_resent", entityType: "resale_payout", entityId: p.id });
  });
}

/** Admin: M-Pesa never confirmed a payout and the org portal shows it wasn't sent. */
export async function markPayoutFailed(payoutId: string, adminId: string) {
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(resalePayouts).where(eq(resalePayouts.id, payoutId)).for("update");
    if (!p || p.status !== "sending") throw new UserError("Only payouts waiting for M-Pesa can be marked as not sent.");
    await tx.update(resalePayouts).set({ status: "failed", note: "Marked as not sent by an admin", updatedAt: new Date() }).where(eq(resalePayouts.id, p.id));
    await audit(tx, { actorUserId: adminId, action: "resale.payout_marked_failed", entityType: "resale_payout", entityId: p.id, metadata: { originatorId: p.b2cOriginatorId } });
  });
}

/**
 * The buyer reports that a resale ticket didn't work, until 24h/72h after the event.
 * If the money hasn't left yet the payout is paused; otherwise the report goes to an admin
 * who can refund the buyer.
 */
export async function disputeResale(bookingId: string, reason: string, actorUserId: string | null) {
  const text = reason.trim().slice(0, 1000);
  if (text.length < 10) throw new UserError("Tell us what went wrong (at least a sentence).");
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(resalePayouts).where(eq(resalePayouts.bookingId, bookingId)).for("update");
    if (!p) throw new UserError("This booking isn't a resale purchase.");
    if (p.disputedAt) throw new UserError("You've already reported this ticket. Our team will contact you.");
    const [ctx] = await tx
      .select({ kind: resaleListings.kind, endsAt: events.endsAt })
      .from(resaleListings)
      .innerJoin(bookings, eq(bookings.id, p.bookingId))
      .innerJoin(events, eq(events.id, bookings.eventId))
      .where(eq(resaleListings.id, p.listingId));
    if (p.status === "cancelled" || !ctx || reportDeadline(ctx.kind, ctx.endsAt) <= new Date()) {
      throw new UserError("The window for reporting a problem with this ticket has closed. Contact support.");
    }
    const pause = p.status === "held" || p.status === "failed";
    await tx
      .update(resalePayouts)
      .set({ ...(pause ? { status: "disputed" as const } : {}), disputeReason: text, disputedAt: new Date(), updatedAt: new Date() })
      .where(eq(resalePayouts.id, p.id));
    await audit(tx, { actorUserId, action: "resale.disputed", entityType: "resale_payout", entityId: p.id, metadata: { bookingId, reason: text.slice(0, 300), payoutStatus: p.status } });
  });
}

async function lockOpenDispute(tx: Tx, payoutId: string) {
  const [p] = await tx.select().from(resalePayouts).where(eq(resalePayouts.id, payoutId)).for("update");
  if (!p || !p.disputedAt || p.disputeResolvedAt) throw new UserError("This report has already been decided.");
  return p;
}

/** Admin sides with the seller: a paused payout is sent; one already paid stays paid. */
export async function releaseDisputedPayout(payoutId: string, adminId: string, note: string) {
  return db.transaction(async (tx) => {
    const p = await lockOpenDispute(tx, payoutId);
    const resume = p.status === "disputed";
    await tx
      .update(resalePayouts)
      .set({ ...(resume ? { status: "held" as const } : {}), disputeResolvedAt: new Date(), note: note.trim().slice(0, 500) || "Report closed for the seller", updatedAt: new Date() })
      .where(eq(resalePayouts.id, p.id));
    if (resume) await enqueuePayout(tx, p.id);
    await audit(tx, { actorUserId: adminId, action: "resale.dispute_released", entityType: "resale_payout", entityId: p.id, metadata: { note } });
  });
}

/** Admin sides with the buyer: full refund of the resale booking. An unsent payout is cancelled; a sent one is TikoSoko's loss. */
export async function refundDisputedResale(payoutId: string, adminId: string, note: string) {
  return db.transaction(async (tx) => {
    const p = await lockOpenDispute(tx, payoutId);
    await refundBooking(tx, { bookingId: p.bookingId, actorUserId: adminId, reason: `Resale dispute upheld: ${note.trim().slice(0, 300) || "ticket didn't work"}`, returnInventory: false });
    await tx.update(resalePayouts).set({ disputeResolvedAt: new Date(), updatedAt: new Date() }).where(eq(resalePayouts.id, p.id));
  });
}

/** Admin records an M-Pesa payout they sent by hand from the org portal. */
export async function markPayoutPaid(payoutId: string, receipt: string, adminId: string) {
  const ref = receipt.trim().toUpperCase();
  if (!/^[A-Z0-9]{8,14}$/.test(ref)) throw new UserError("Enter the M-Pesa receipt of the payout, e.g. SJK3H7QX2P.");
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(resalePayouts).where(eq(resalePayouts.id, payoutId)).for("update");
    if (!p || !["held", "failed", "sending"].includes(p.status)) throw new UserError("Only unpaid payouts can be marked paid.");
    await tx.update(resalePayouts).set({ status: "paid", paidAt: new Date(), paidBy: adminId, payoutReference: ref, updatedAt: new Date() }).where(eq(resalePayouts.id, p.id));
    await audit(tx, { actorUserId: adminId, action: "resale.payout_paid", entityType: "resale_payout", entityId: p.id, metadata: { receipt: ref, amountMinor: p.amountMinor, via: "manual", previousStatus: p.status } });
  });
}

export type PayoutTab = "ready" | "sending" | "failed" | "disputed" | "paid";

export async function adminPayouts(tab: PayoutTab) {
  const where =
    tab === "ready"
      ? eq(resalePayouts.status, "held")
      : tab === "sending"
        ? eq(resalePayouts.status, "sending")
        : tab === "failed"
          ? eq(resalePayouts.status, "failed")
          : tab === "disputed"
            ? and(isNotNull(resalePayouts.disputedAt), isNull(resalePayouts.disputeResolvedAt))
            : inArray(resalePayouts.status, ["paid", "cancelled"]);
  return db
    .select({
      payout: resalePayouts,
      listingRef: resaleListings.reference,
      kind: resaleListings.kind,
      bookingRef: bookings.reference,
      buyerName: bookings.buyerName,
      buyerEmail: bookings.buyerEmail,
      eventTitle: events.title,
      sellerName: users.name,
      sellerEmail: users.email,
    })
    .from(resalePayouts)
    .innerJoin(resaleListings, eq(resaleListings.id, resalePayouts.listingId))
    .innerJoin(bookings, eq(bookings.id, resalePayouts.bookingId))
    .innerJoin(events, eq(events.id, bookings.eventId))
    .innerJoin(users, eq(users.id, resalePayouts.sellerUserId))
    .where(where)
    .orderBy(tab === "paid" ? desc(resalePayouts.updatedAt) : resalePayouts.releaseAt)
    .limit(300);
}

export async function payoutForBooking(bookingId: string) {
  const [p] = await db.select().from(resalePayouts).where(eq(resalePayouts.bookingId, bookingId));
  return p ?? null;
}

export async function sellerPayouts(userId: string) {
  return db.select().from(resalePayouts).where(eq(resalePayouts.sellerUserId, userId));
}

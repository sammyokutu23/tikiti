"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/db";
import { eventReports, refunds, sessions, users } from "@/db/schema";
import { withFlash } from "@/components/dash/flash";
import { UserError, userMessage } from "@/lib/errors";
import { audit } from "@/server/audit";
import { requireAdmin } from "@/server/auth/guards";
import { refreshDeliveryStatus, removeSuppression, resendDelivery, retryConfigFailures, retryDelivery } from "@/server/email/admin";
import { resendConfig, senderDomainStatus } from "@/server/email/resend";
import { cancelEvent, refundBooking, revokeTicket } from "@/server/bookings/refunds";
import { retryJob } from "@/server/jobs/queue";
import { processDueJobs } from "@/server/jobs/queue";
import { setEventHidden, setOrganizerVerification } from "@/server/organizers/service";
import { checkMpesaPaymentStatus, resolveMpesaPayment } from "@/server/payments/mpesa";
import { approvePaybillPayment, rejectPaybillPayment } from "@/server/payments/paybill";
import { setPaybillConfig } from "@/server/payments/providers/paybill";
import { completeRefund } from "@/server/payments/service";
import { MAX_COMMISSION_BPS, setCommissionBps, getCommissionBps } from "@/server/settings";
import { bannerLimitsSchema, setBannerLimits } from "@/server/banners/service";
import { planPolicySchema, setPlanPolicy } from "@/server/plans/policy";
import { adminCancelPlan, adminResolveLatePayment } from "@/server/plans/service";
import { readResaleUpload } from "@/server/resale/documents";
import {
  approveExternalListing,
  approveExternalSchema,
  cancelListing,
  correctedDetailsSchema,
  correctExternalListingDetails,
  rejectExternalListing,
  replaceListingTicketFile,
  requeueListingChecks,
} from "@/server/resale/listings";
import { ensureOutsideEventBanner, publishSellerBanner } from "@/server/resale/banner";
import { markPayoutFailed, markPayoutPaid, refundDisputedResale, releaseDisputedPayout, resendPayout } from "@/server/resale/payouts";

const back = (fd: FormData, fallback: string) => {
  const b = String(fd.get("back") ?? "");
  return b.startsWith("/admin") ? b : fallback;
};

async function run(fd: FormData, fallback: string, fn: () => Promise<string>) {
  const to = back(fd, fallback);
  let msg: string;
  try {
    msg = await fn();
  } catch (err) {
    redirect(withFlash(to, "error", userMessage(err)));
  }
  revalidatePath("/", "layout");
  redirect(withFlash(to, "ok", msg));
}

export async function verifyOrganizerAction(fd: FormData) {
  const admin = await requireAdmin();
  const status = String(fd.get("status")) as "verified" | "rejected" | "suspended" | "pending";
  if (!["verified", "rejected", "suspended", "pending"].includes(status)) throw new Error("bad status");
  await run(fd, "/admin/organizers", async () => {
    await setOrganizerVerification(String(fd.get("organizerId")), status, admin, String(fd.get("note") ?? "").slice(0, 500));
    return `Organizer marked ${status}.`;
  });
}

export async function hideEventAction(fd: FormData) {
  const admin = await requireAdmin();
  const hidden = fd.get("hidden") === "true";
  await run(fd, "/admin/events", async () => {
    await setEventHidden(String(fd.get("eventId")), hidden, admin, String(fd.get("reason") ?? "").slice(0, 300));
    return hidden ? "Event hidden from the public." : "Event restored.";
  });
}

export async function adminCancelEventAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/events", async () => {
    const reason = String(fd.get("reason") ?? "").trim() || "Cancelled by TikoSoko moderation";
    const r = await cancelEvent({ eventId: String(fd.get("eventId")), actorUserId: admin.id, reason });
    return `Event cancelled; ${r.refunded} booking(s) refunded.`;
  });
}

export async function resolveReportAction(fd: FormData) {
  const admin = await requireAdmin();
  const status = fd.get("status") === "dismissed" ? "dismissed" : "resolved";
  await run(fd, "/admin/events", async () => {
    await db.update(eventReports).set({ status, resolvedBy: admin.id, resolvedAt: new Date() }).where(eq(eventReports.id, String(fd.get("reportId"))));
    await audit(null, { actorUserId: admin.id, action: `report.${status}`, entityType: "event_report", entityId: String(fd.get("reportId")) });
    return `Report ${status}.`;
  });
}

export async function setCommissionAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/finance", async () => {
    const pct = Number(String(fd.get("percent") ?? "").trim());
    const bps = Math.round(pct * 100);
    if (!Number.isFinite(pct) || bps < 0 || bps > MAX_COMMISSION_BPS) throw new UserError(`Enter a rate between 0 and ${MAX_COMMISSION_BPS / 100}%.`);
    const previous = await getCommissionBps();
    await db.transaction(async (tx) => {
      await setCommissionBps(tx, bps, admin.id);
      await audit(tx, { actorUserId: admin.id, action: "settings.commission_changed", entityType: "settings", entityId: "commission_bps", metadata: { previous, next: bps } });
    });
    return `Commission set to ${(bps / 100).toFixed(2)}% for new bookings. Existing bookings keep their snapshotted rate.`;
  });
}

export async function adminRefundAction(fd: FormData) {
  const admin = await requireAdmin();
  const id = String(fd.get("bookingId"));
  await run(fd, `/admin/bookings/${id}`, async () => {
    await db.transaction((tx) =>
      refundBooking(tx, {
        bookingId: id,
        actorUserId: admin.id,
        reason: String(fd.get("reason") ?? "").slice(0, 300) || "Refunded by TikoSoko support",
        returnInventory: fd.get("returnInventory") === "on",
      }),
    );
    return "Refund initiated.";
  });
}

export async function adminRevokeTicketAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/tickets", async () => {
    await revokeTicket({ ticketId: String(fd.get("ticketId")), actorUserId: admin.id, reason: String(fd.get("reason") ?? "") || "Revoked by TikoSoko support" });
    return "Ticket revoked.";
  });
}

/** Retry a failed delivery in place (same Idempotency-Key, so never a duplicate). Never re-charges or re-issues tickets. */
export async function retryEmailAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/operations", async () => {
    await retryDelivery(String(fd.get("deliveryId")), admin.id);
    await processDueJobs(5);
    return "Email re-queued.";
  });
}

/** Send a new copy (new delivery), optionally to a corrected address. */
export async function resendEmailAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/operations", async () => {
    const to = String(fd.get("toEmail") ?? "").trim();
    await resendDelivery(String(fd.get("deliveryId")), admin.id, to || undefined);
    await processDueJobs(5);
    return to ? `Email queued to ${to}.` : "New copy queued.";
  });
}

export async function retryConfigFailuresAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/operations", async () => {
    const n = await retryConfigFailures(admin.id);
    await processDueJobs(10);
    return `${n} email${n === 1 ? "" : "s"} re-queued.`;
  });
}

export async function refreshEmailStatusAction(fd: FormData) {
  await requireAdmin();
  await run(fd, "/admin/operations", async () => `Resend reports: ${await refreshDeliveryStatus(String(fd.get("deliveryId")))}.`);
}

export async function removeSuppressionAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/operations", async () => {
    await removeSuppression(String(fd.get("suppressionId")), admin.id);
    return "Address can receive email again.";
  });
}

export async function checkSenderDomainAction(fd: FormData) {
  await requireAdmin();
  await run(fd, "/admin/operations", async () => {
    const r = await senderDomainStatus(resendConfig());
    return `Sender domain ${r.domain}: ${r.status}.`;
  });
}

export async function retryJobAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/operations", async () => {
    await retryJob(String(fd.get("jobId")));
    await audit(null, { actorUserId: admin.id, action: "job.retried", entityType: "job", entityId: String(fd.get("jobId")) });
    await processDueJobs(5);
    return "Job re-queued.";
  });
}

export async function runWorkerAction(fd: FormData) {
  await requireAdmin();
  await run(fd, "/admin/operations", async () => {
    const r = await processDueJobs(25);
    return `Processed ${r.processed} job(s), ${r.failed} failed.`;
  });
}

export async function setUserStatusAction(fd: FormData) {
  const admin = await requireAdmin();
  const userId = String(fd.get("userId"));
  const status = fd.get("status") === "suspended" ? "suspended" : "active";
  await run(fd, "/admin/users", async () => {
    if (userId === admin.id) return "You can't change your own status.";
    await db.transaction(async (tx) => {
      await tx.update(users).set({ status, updatedAt: new Date() }).where(and(eq(users.id, userId)));
      if (status === "suspended") await tx.delete(sessions).where(eq(sessions.userId, userId));
      await audit(tx, { actorUserId: admin.id, action: `user.${status}`, entityType: "user", entityId: userId });
    });
    return `User ${status}.`;
  });
}


// ─── M-Pesa reconciliation ───────────────────────────────────────────────────

export async function mpesaCheckStatusAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/operations", async () => {
    const paymentId = String(fd.get("paymentId"));
    const outcome = await checkMpesaPaymentStatus(paymentId, { manual: true });
    await audit(null, { actorUserId: admin.id, action: "payment.status_checked", entityType: "payment", entityId: paymentId, metadata: { outcome } });
    await processDueJobs(5);
    return `M-Pesa status check: ${outcome.replace(/_/g, " ")}.`;
  });
}

export async function mpesaResolveAction(fd: FormData) {
  const admin = await requireAdmin();
  const resolution = String(fd.get("resolution"));
  if (resolution !== "paid" && resolution !== "not_paid") throw new Error("bad resolution");
  await run(fd, "/admin/operations", async () => {
    const outcome = await resolveMpesaPayment({
      paymentId: String(fd.get("paymentId")),
      resolution,
      receipt: String(fd.get("receipt") ?? ""),
      actorUserId: admin.id,
    });
    await processDueJobs(5);
    return `Payment resolved: ${outcome.replace(/_/g, " ")}.`;
  });
}

// ─── Manual Paybill payments ─────────────────────────────────────────────────

export async function paybillApproveAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/paybill", async () => {
    if (fd.get("checked") !== "on") throw new UserError("Confirm that you found the code and the full amount on the statement.");
    const outcome = await approvePaybillPayment(String(fd.get("paymentId")), admin.id);
    await processDueJobs(5);
    if (outcome === "booking_confirmed" || outcome === "late_payment_confirmed") return "Payment approved. Tickets issued.";
    if (outcome.endsWith("refunded")) return "Payment recorded, but the tickets couldn't be issued. Send the refund and record it under Operations.";
    throw new UserError(`Not approved: ${outcome.replace(/_/g, " ")}.`);
  });
}

export async function setPaybillAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/paybill", async () => {
    const text = (k: string) => String(fd.get(k) ?? "");
    const c = await setPaybillConfig({ number: text("number"), account: text("account"), name: text("name") }, admin);
    return `Saved. Customers now pay Paybill ${c.number}, account ${c.account}.`;
  });
}

export async function paybillRejectAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/paybill", async () => {
    const outcome = await rejectPaybillPayment(String(fd.get("paymentId")), admin.id, String(fd.get("note") ?? ""));
    if (outcome !== "payment_failed") throw new UserError(`Not rejected: ${outcome.replace(/_/g, " ")}.`);
    await processDueJobs(5);
    return "Code rejected. The customer can send another one.";
  });
}

export async function recordManualRefundAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/operations", async () => {
    const reference = String(fd.get("reversalReference") ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9]{8,20}$/.test(reference)) throw new UserError("Enter the M-Pesa reversal transaction ID.");
    const [refund] = await db.select().from(refunds).where(eq(refunds.id, String(fd.get("refundId"))));
    if (!refund || refund.status !== "manual_required" || !refund.paymentTransactionId) throw new UserError("This refund isn't awaiting a manual reversal.");
    await completeRefund(refund.id, refund.paymentTransactionId, reference, admin.id);
    return "Refund recorded as completed.";
  });
}

export async function setBannerLimitsAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/ai-banners", async () => {
    const num = (k: string) => Number(fd.get(k));
    const parsed = bannerLimitsSchema.safeParse({
      enabled: fd.get("enabled") === "on",
      imagesPerOrganizerPerDay: num("imagesPerOrganizerPerDay"),
      imagesPerOrganizerPerMonth: num("imagesPerOrganizerPerMonth"),
      imagesPlatformPerMonth: num("imagesPlatformPerMonth"),
      maxImagesPerRequest: num("maxImagesPerRequest"),
      requestsPerUserPerMinute: num("requestsPerUserPerMinute"),
    });
    if (!parsed.success) throw new UserError(`Invalid limits: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
    await setBannerLimits(parsed.data, admin);
    return "AI banner limits saved.";
  });
}

export async function setPlanPolicyAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/payment-plans", async () => {
    const num = (k: string) => Number(fd.get(k));
    const parsed = planPolicySchema.safeParse({
      enabled: fd.get("enabled") === "on",
      depositBps: Math.round(num("depositPercent") * 100),
      installmentOptions: fd.getAll("installmentOptions").map(Number),
      minDaysBeforeEvent: num("minDaysBeforeEvent"),
      finalDeadlineHours: num("finalDeadlineHours"),
      minDaysBetweenPayments: num("minDaysBetweenPayments"),
      overdueGraceHours: num("overdueGraceHours"),
      reminderDaysBefore: num("reminderDaysBefore"),
      minBookingTotalKes: num("minBookingTotalKes"),
      minInstallmentKes: num("minInstallmentKes"),
      cancellationFeeBps: Math.round(num("cancellationFeePercent") * 100),
    });
    if (!parsed.success) throw new UserError(`Invalid policy: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    await setPlanPolicy(parsed.data, admin);
    return "Installment policy saved. It applies to new plans only — existing plans keep the terms customers accepted.";
  });
}

export async function adminCancelPlanAction(fd: FormData) {
  const admin = await requireAdmin();
  const id = String(fd.get("planId") ?? "");
  await run(fd, `/admin/payment-plans/${id}`, async () => {
    const reason = String(fd.get("reason") ?? "").trim();
    if (reason.length < 5) throw new UserError("Give a short reason (it's recorded in the audit log).");
    const r = await adminCancelPlan(id, admin, reason);
    await processDueJobs(5);
    return r.refundMinor > 0 ? `Plan cancelled; refund of KES ${(r.refundMinor / 100).toLocaleString("en-KE")} started.` : "Plan cancelled.";
  });
}

export async function resolveLatePlanPaymentAction(fd: FormData) {
  const admin = await requireAdmin();
  const id = String(fd.get("planId") ?? "");
  await run(fd, `/admin/payment-plans/${id}`, async () => {
    const action = fd.get("resolution") === "reinstate" ? "reinstate" : "refund";
    const msg = await adminResolveLatePayment(id, admin, action);
    await processDueJobs(5);
    return msg;
  });
}

// ─── Resale marketplace ──────────────────────────────────────────────────────

export async function approveResaleAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/resale", async () => {
    const parsed = approveExternalSchema.safeParse({
      mode: fd.get("mode"),
      eventId: fd.get("eventId") || undefined,
      title: fd.get("title"),
      venue: fd.get("venue"),
      city: fd.get("city"),
      category: fd.get("category"),
      startsAtLocal: fd.get("startsAtLocal"),
      endsAtLocal: fd.get("endsAtLocal"),
    });
    if (!parsed.success) throw new UserError(parsed.error.issues[0]?.message ?? "Check the event details.");
    const listingId = String(fd.get("listingId"));
    const { eventId } = await approveExternalListing(listingId, parsed.data, admin.id);
    const bannerId = String(fd.get("sellerBanner") ?? "");
    if (parsed.data.mode === "create" && /^[0-9a-f-]{36}$/i.test(bannerId)) {
      try {
        if (await publishSellerBanner(listingId, bannerId, admin)) return "Ticket listed and live on the marketplace, with the seller's banner.";
      } catch (err) {
        return `Ticket listed and live on the marketplace, but the seller's banner couldn't be saved: ${userMessage(err)} Use “Make banner” on the For sale tab for an AI one.`;
      }
    }
    // Outside events have no cover; the listing is already live, so a failed banner only needs a retry.
    try {
      const made = await ensureOutsideEventBanner(eventId, admin);
      return made ? "Ticket listed and live on the marketplace, with an AI banner." : "Ticket listed and live on the marketplace.";
    } catch (err) {
      return `Ticket listed and live on the marketplace, but the banner couldn't be made: ${userMessage(err)} Use “Make banner” on the For sale tab to try again.`;
    }
  });
}

export async function makeResaleBannerAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/resale?tab=active", async () => {
    const made = await ensureOutsideEventBanner(String(fd.get("eventId")), admin);
    return made ? "Banner made and set as the event cover." : "This event already has a cover.";
  });
}

export async function replaceResaleDetailsAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/resale", async () => {
    const values = Object.fromEntries(["eventName", "venue", "city", "startsAtLocal", "ticketTypeName", "platform", "orderRef", "mpesaCode", "note"].map((k) => [k, String(fd.get(k) ?? "")]));
    const parsed = correctedDetailsSchema.safeParse(values);
    if (!parsed.success) throw new UserError(parsed.error.issues[0]?.message ?? "Check the ticket details.");
    await correctExternalListingDetails(String(fd.get("listingId")), parsed.data, admin.id);
    await processDueJobs(5);
    return "Old details withdrawn and the new details saved. Checks run again on the new details.";
  });
}

export async function replaceResaleTicketFileAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/resale", async () => {
    const file = await readResaleUpload(fd.get("ticketFile"), "new ticket file");
    await replaceListingTicketFile(String(fd.get("listingId")), file, admin.id);
    await processDueJobs(5);
    return "Old ticket file withdrawn and the new one saved. Checks are running again on the new file.";
  });
}

export async function rerunResaleChecksAction(fd: FormData) {
  await requireAdmin();
  await run(fd, "/admin/resale", async () => {
    await requeueListingChecks(String(fd.get("listingId")));
    await processDueJobs(5);
    return "Checks queued. Results appear on the ticket in a moment.";
  });
}

export async function rejectResaleAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/resale", async () => {
    await rejectExternalListing(String(fd.get("listingId")), String(fd.get("note") ?? ""), admin.id);
    return "Listing rejected; the seller has been emailed.";
  });
}

export async function adminWithdrawResaleAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/resale?tab=active", async () => {
    await cancelListing(String(fd.get("listingId")), admin);
    return "Listing withdrawn.";
  });
}

export async function markResalePayoutPaidAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/resale?tab=payouts", async () => {
    await markPayoutPaid(String(fd.get("payoutId")), String(fd.get("receipt") ?? ""), admin.id);
    return "Payout recorded as paid.";
  });
}

export async function resendResalePayoutAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/resale?tab=payouts", async () => {
    await resendPayout(String(fd.get("payoutId")), admin.id);
    return "Sending the payout over M-Pesa.";
  });
}

export async function markResalePayoutFailedAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/resale?tab=payouts&p=sending", async () => {
    await markPayoutFailed(String(fd.get("payoutId")), admin.id);
    return "Marked as not sent. You can send it again.";
  });
}

export async function resolveResaleDisputeAction(fd: FormData) {
  const admin = await requireAdmin();
  await run(fd, "/admin/resale?tab=payouts&p=disputed", async () => {
    const note = String(fd.get("note") ?? "");
    if (fd.get("decision") === "refund") {
      await refundDisputedResale(String(fd.get("payoutId")), admin.id, note);
      return "Buyer refunded. A payout that hadn't gone out yet was cancelled.";
    }
    await releaseDisputedPayout(String(fd.get("payoutId")), admin.id, note);
    return "Report closed in the seller's favour.";
  });
}

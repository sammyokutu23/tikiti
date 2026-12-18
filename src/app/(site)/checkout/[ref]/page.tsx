import { and, desc, eq, inArray } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";
import { Clock, ShieldAlert } from "lucide-react";
import { db } from "@/db";
import { bookingItems, events, paymentTransactions, resaleListings } from "@/db/schema";
import { Countdown, PaymentForm } from "@/app/(site)/checkout/forms";
import { PaybillForm } from "@/app/(site)/checkout/paybill-form";
import { cancelCheckoutAction } from "@/app/(site)/checkout/actions";
import { OrderSummary } from "@/components/events/order-summary";
import { Alert, ButtonLink, Card, EmptyState } from "@/components/ui";
import { SubmitButton } from "@/components/ui/submit-button";
import { randomToken } from "@/lib/crypto";
import { formatPhone } from "@/lib/utils";
import { authorizeBooking } from "@/server/bookings/authorize";
import { expireStaleBookings } from "@/server/bookings/lifecycle";
import { checkoutPaymentModes } from "@/server/payments/options";
import { openPaybillClaim } from "@/server/payments/paybill";
import { paybillConfigStatus } from "@/server/payments/providers/paybill";
import { formatDateTime } from "@/lib/dates";
import { loadPlan, planOfferForBooking } from "@/server/plans/service";
import { PaymentChoice, PlanCheckoutForm } from "@/app/(site)/bookings/plan-forms";

export const metadata = { title: "Payment", robots: { index: false } };

export default async function PaymentPage({ params, searchParams }: PageProps<"/checkout/[ref]">) {
  const { ref } = await params;
  const { access: q } = await searchParams;
  await expireStaleBookings();
  const access = await authorizeBooking(ref, typeof q === "string" ? q : null);
  if (!access) {
    return (
      <div className="mx-auto max-w-lg px-4 py-16">
        <EmptyState icon={<ShieldAlert className="size-6" />} title="We can't open this checkout" body="Use the same browser you started checkout in, or the link from your email." action={<ButtonLink href="/bookings/find">Find my booking</ButtonLink>} />
      </div>
    );
  }
  const { booking, token } = access;
  if (booking.status === "confirmed" || booking.status === "refunded" || booking.status === "failed") {
    redirect(`/bookings/${ref}${token ? `?access=${token}` : ""}`);
  }
  const [event] = await db.select().from(events).where(eq(events.id, booking.eventId));
  if (!event) notFound();
  const items = await db.select().from(bookingItems).where(eq(bookingItems.bookingId, booking.id));
  const [inFlight] = await db
    .select({ id: paymentTransactions.id })
    .from(paymentTransactions)
    .where(and(eq(paymentTransactions.bookingId, booking.id), eq(paymentTransactions.provider, "daraja"), inArray(paymentTransactions.status, ["created", "pending"])));
  const statusHref = `/checkout/${ref}/status${token ? `?access=${token}` : ""}`;
  if (await openPaybillClaim(booking.id)) redirect(statusHref);
  const modes = await checkoutPaymentModes();
  const paybill = modes.mpesa === "manual" ? await paybillConfigStatus() : null;
  const [rejected] = paybill
    ? await db
        .select({ reason: paymentTransactions.failureReason })
        .from(paymentTransactions)
        .where(and(eq(paymentTransactions.bookingId, booking.id), eq(paymentTransactions.provider, "paybill"), eq(paymentTransactions.status, "failed")))
        .orderBy(desc(paymentTransactions.createdAt))
        .limit(1)
    : [];
  const paybillForm = (lapsed: boolean) =>
    paybill?.ok ? (
      <PaybillForm reference={booking.reference} access={token} totalMinor={booking.totalMinor} paybill={paybill.config} rejectedReason={rejected?.reason} lapsed={lapsed} />
    ) : null;
  // A plan whose deposit request was already sent is managed from the booking page.
  const existingPlan = await loadPlan(booking.id);
  if (existingPlan && existingPlan.plan.status !== "awaiting_deposit") redirect(`/bookings/${ref}${token ? `?access=${token}` : ""}`);
  // Payment plans hold new inventory; a resale is a single existing ticket, paid in full.
  const offer = booking.status === "pending" && !booking.resaleListingId ? await planOfferForBooking(booking, event) : null;
  const [resale] = booking.resaleListingId
    ? await db.select({ ticketTypeName: resaleListings.ticketTypeName, reference: resaleListings.reference }).from(resaleListings).where(eq(resaleListings.id, booking.resaleListingId))
    : [];
  const lines = resale
    ? [{ name: `${resale.ticketTypeName} (resale)`, quantity: 1, unitPriceMinor: booking.subtotalMinor }]
    : items.map((i) => ({ name: i.ticketTypeName, quantity: i.quantity, unitPriceMinor: i.unitPriceMinor }));

  const summary = (
    <OrderSummary
      event={event}
      lines={lines}
      feeLabel={resale ? "Resale fee (10%)" : undefined}
      subtotalMinor={booking.subtotalMinor}
      feesMinor={booking.feesMinor}
      discountMinor={booking.discountMinor}
      totalMinor={booking.totalMinor}
      footer={<p className="text-xs text-muted">Booking reference <span className="font-mono text-fg">{booking.reference}</span></p>}
    />
  );

  if (booking.status !== "pending") {
    return (
      <div className="mx-auto max-w-lg space-y-6 px-4 py-12">
        <Alert tone="warning" title={booking.status === "expired" ? "Your reservation expired" : "This order was cancelled"}>
          {paybill?.ok
            ? "The tickets have been released, so please don't pay for this order now. If you already paid, send us your M-Pesa code below. We'll confirm your booking if tickets are left, or refund you."
            : "The tickets have been released. If you were charged, you'll be refunded automatically or your booking will be confirmed if tickets are still available."}
        </Alert>
        {paybillForm(true)}
        {summary}
        <ButtonLink href={resale ? "/resale" : `/events/${event.slug}`} full>{resale ? "Back to resale tickets" : "Start a new order"}</ButtonLink>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl px-4 pb-16 pt-5 sm:px-6 sm:pt-10">
      <div className="mb-6">
        <p className="text-xs text-muted">Step 2 of 2</p>
        <h1 className="text-xl font-bold tracking-tight sm:text-2xl">Payment</h1>
      </div>
      <div className="grid gap-8 lg:grid-cols-[1fr_380px]">
        <div className="space-y-5">
          <Card className="flex items-center gap-3 p-4">
            <Clock className="size-5 text-muted" aria-hidden />
            <p className="text-sm">
              Tickets reserved for <strong><Countdown expiresAt={booking.expiresAt.toISOString()} /></strong>. {paybill ? "Pay and send your M-Pesa code before the timer runs out." : "Complete payment before the timer runs out."}
            </p>
          </Card>
          {inFlight && (
            <Alert tone="info" title="An M-Pesa prompt is already on its way">
              Check your phone and enter your PIN there. <a href={statusHref} className="underline">See payment status</a> — don&apos;t pay twice.
            </Alert>
          )}
          {(() => {
            const full = paybillForm(false) ?? (
              <PaymentForm
                reference={booking.reference}
                access={token}
                idempotencyKey={`pay_${randomToken(18)}`}
                phone={formatPhone(booking.buyerPhone)}
                totalMinor={booking.totalMinor}
                failed={booking.paymentStatus === "failed"}
                modes={modes}
              />
            );
            if (!offer || booking.totalMinor === 0 || paybill) return full;
            if (!offer.available) {
              // Always show the option so buyers know it exists, with the reason it isn't available here.
              return (
                <PaymentChoice
                  full={full}
                  plan={
                    <Alert tone="info" title="Lipa Mdogo Mdogo isn't available for this order">
                      {offer.reason} Choose “Pay in full” to complete your booking.
                    </Alert>
                  }
                />
              );
            }
            return (
              <PaymentChoice
                full={full}
                plan={
                  <PlanCheckoutForm
                    reference={booking.reference}
                    access={token}
                    idempotencyKey={`plan_${randomToken(18)}`}
                    phone={formatPhone(booking.buyerPhone)}
                    totalMinor={booking.totalMinor}
                    refundPolicy={event.refundPolicy}
                    terms={offer.terms}
                    options={offer.options.map((o) => ({
                      installmentCount: o.installmentCount,
                      depositMinor: o.depositMinor,
                      finalDueLabel: formatDateTime(o.finalDueAt, event.timezone),
                      lines: o.lines.map((l) => ({ sequence: l.sequence, amountMinor: l.amountMinor, dueLabel: formatDateTime(l.dueAt, event.timezone) })),
                    }))}
                  />
                }
              />
            );
          })()}
          <form action={cancelCheckoutAction} className="text-center">
            <input type="hidden" name="reference" value={booking.reference} />
            <input type="hidden" name="access" value={token ?? ""} />
            <SubmitButton variant="ghost" size="sm">Cancel order and release tickets</SubmitButton>
          </form>
        </div>
        <div>{summary}</div>
      </div>
    </div>
  );
}

import Link from "next/link";
import { Flash } from "@/components/dash/flash";
import { Alert, Card, EmptyState, Field, Input, inputClasses, PageHeader, Section, StatusBadge, Table } from "@/components/ui";
import { SubmitButton } from "@/components/ui/submit-button";
import { formatDateTime } from "@/lib/dates";
import { env } from "@/lib/env";
import { formatMoney } from "@/lib/money";
import { formatPhone } from "@/lib/utils";
import { adminPaybillPayments, claimedCode } from "@/server/payments/paybill";
import { paybillConfigStatus } from "@/server/payments/providers/paybill";
import { paybillApproveAction, paybillRejectAction, setPaybillAction } from "../actions";

export const metadata = { title: "Payments to verify" };

export default async function AdminPaybill({ searchParams }: PageProps<"/admin/paybill">) {
  const sp = await searchParams;
  const { open, decided } = await adminPaybillPayments();
  const cfg = await paybillConfigStatus();
  return (
    <div className="space-y-8">
      <PageHeader
        title="Payments to verify"
        subtitle={cfg.ok ? `Paybill ${cfg.config.number} · Account ${cfg.config.account}${env.mpesaProvider === "paybill" ? "" : " · currently switched off"}` : "Customers pay the Paybill and send us their M-Pesa code"}
      />
      <Flash sp={sp} />
      {env.mpesaProvider === "paybill" && !cfg.ok && <Alert tone="danger" title="Customers can't pay yet">Add your Paybill details below.</Alert>}
      <Section title={`Waiting for you (${open.length})`}>
        {open.length === 0 ? (
          <EmptyState title="Nothing to verify" body="New M-Pesa codes from customers appear here." />
        ) : (
          <div className="space-y-4">
            <Alert tone="warning" title="Check your statement first">A code from a customer isn&apos;t proof of payment, and screenshots can be faked. Approve only when the code and the full amount are on your M-Pesa or bank statement.</Alert>
            {open.map(({ p, booking, eventTitle, eventStatus }) => (
              <Card key={p.id} className="space-y-4 p-4 sm:p-5">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <p className="text-xs text-muted">M-Pesa code</p>
                    <p className="select-all font-mono text-2xl font-bold tracking-wide">{claimedCode(p.providerReference)}</p>
                  </div>
                  <div className="sm:text-right">
                    <p className="text-xs text-muted">Amount you should have received</p>
                    <p className="text-2xl font-bold tabular-nums">{formatMoney(p.amountMinor)}</p>
                  </div>
                </div>
                <p className="text-sm text-muted">
                  <span className="text-fg">{booking.buyerName}</span> · {formatPhone(booking.buyerPhone)} · {eventTitle} ·{" "}
                  <Link href={`/admin/bookings/${booking.id}`} className="font-mono underline">{booking.reference}</Link> · sent {formatDateTime(p.createdAt)}
                </p>
                {booking.status !== "pending" && <Alert tone="info">The reservation is {booking.status}. Approving issues the tickets if any are left; otherwise it records a refund for you to send.</Alert>}
                {eventStatus !== "published" && <Alert tone="danger">This event is {eventStatus}.</Alert>}
                {p.status === "reconciliation_required" && <Alert tone="danger">{p.failureReason}</Alert>}
                <div className="grid gap-4 border-t border-line pt-4 md:grid-cols-2">
                  <form action={paybillApproveAction} className="space-y-3">
                    <input type="hidden" name="paymentId" value={p.id} />
                    <label className="flex items-start gap-3 text-sm">
                      <input type="checkbox" name="checked" required className="mt-0.5 size-5 shrink-0 accent-white" />
                      <span>I found this code and {formatMoney(p.amountMinor)} on the statement</span>
                    </label>
                    <SubmitButton pendingLabel="Approving…">Approve and send tickets</SubmitButton>
                  </form>
                  <form action={paybillRejectAction} className="space-y-3">
                    <input type="hidden" name="paymentId" value={p.id} />
                    <input name="note" maxLength={200} aria-label="Reason shown to the customer" placeholder="Reason the customer will see (optional)" className={inputClasses} />
                    <SubmitButton variant="secondary" pendingLabel="Rejecting…">Reject</SubmitButton>
                  </form>
                </div>
              </Card>
            ))}
          </div>
        )}
      </Section>
      <Section title="Where customers pay">
        <Card className="p-4 sm:p-5">
          <form action={setPaybillAction} className="space-y-4">
            <div className="grid gap-4 md:grid-cols-3">
              <Field label="Paybill number" htmlFor="number"><Input id="number" name="number" inputMode="numeric" required autoComplete="off" defaultValue={cfg.ok ? cfg.config.number : ""} /></Field>
              <Field label="Account number" htmlFor="account"><Input id="account" name="account" required autoComplete="off" defaultValue={cfg.ok ? cfg.config.account : ""} /></Field>
              <Field label="Name M-Pesa shows" htmlFor="name" hint="Optional. Customers check it before entering their PIN."><Input id="name" name="name" maxLength={60} autoComplete="off" defaultValue={cfg.ok ? (cfg.config.name ?? "") : ""} /></Field>
            </div>
            <p className="text-sm text-muted">Every customer is told to send money here, so check each digit. Changes apply straight away.</p>
            <SubmitButton variant="secondary" pendingLabel="Saving…">Save payment details</SubmitButton>
          </form>
        </Card>
      </Section>
      <Section title="Recently decided">
        <Table>
          <thead><tr><th>Decided</th><th>Code</th><th>Booking</th><th>Customer</th><th>Amount</th><th>Result</th></tr></thead>
          <tbody>
            {decided.length === 0 ? <tr><td colSpan={6} className="text-muted">No decisions yet.</td></tr> : decided.map(({ p, booking }) => (
              <tr key={p.id}>
                <td className="text-xs">{formatDateTime(p.completedAt ?? p.updatedAt)}</td>
                <td className="font-mono text-xs">{claimedCode(p.providerReference)}</td>
                <td className="font-mono text-xs"><Link href={`/admin/bookings/${booking.id}`} className="hover:underline">{booking.reference}</Link></td>
                <td className="text-xs">{booking.buyerName}</td>
                <td className="tabular-nums">{formatMoney(p.amountMinor)}</td>
                <td><StatusBadge status={p.status} />{p.failureReason && <span className="block max-w-56 text-xs text-muted">{p.failureReason}</span>}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Section>
    </div>
  );
}

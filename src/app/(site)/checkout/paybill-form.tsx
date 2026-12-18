"use client";

import { useActionState, useState } from "react";
import { Check, Copy, Lock } from "lucide-react";
import { Alert, Card, Field, Textarea } from "@/components/ui";
import { SubmitButton } from "@/components/ui/submit-button";
import type { FormState } from "@/lib/forms";
import { formatMoney } from "@/lib/money";
import { submitPaybillCodeAction } from "./actions";

function CopyRow({ label, value, copy }: { label: string; value: string; copy: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center justify-between gap-3 py-3">
      <div className="min-w-0">
        <p className="text-xs text-muted">{label}</p>
        <p className="select-all break-all text-xl font-bold tabular-nums">{value}</p>
      </div>
      <button
        type="button"
        aria-label={`Copy ${label.toLowerCase()}`}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(copy);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          } catch {
            /* clipboard blocked: the value can still be selected */
          }
        }}
        className="flex h-11 shrink-0 items-center gap-1.5 rounded-full border border-line px-4 text-sm hover:border-line-strong"
      >
        {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
        <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );
}

/** Pay a Paybill by hand, then send us the M-Pesa code. `lapsed`: the hold is over, so only accept codes of people who already paid. */
export function PaybillForm({
  reference,
  access,
  totalMinor,
  paybill,
  rejectedReason,
  lapsed = false,
}: {
  reference: string;
  access: string | null;
  totalMinor: number;
  paybill: { number: string; account: string; name: string | null };
  rejectedReason?: string | null;
  lapsed?: boolean;
}) {
  const [state, action, pending] = useActionState(submitPaybillCodeAction, {} as FormState);
  return (
    <div className="space-y-5">
      {rejectedReason && !state.error && (
        <Alert tone="warning" title="We couldn't confirm your last code">{rejectedReason} If you already paid, don&apos;t pay again. Check the code and send it once more.</Alert>
      )}
      {!lapsed && (
        <Card className="space-y-4 p-4 sm:p-5">
          <h2 className="font-semibold">1. Pay with M-Pesa</h2>
          <div className="divide-y divide-line">
            <CopyRow label="Paybill number" value={paybill.number} copy={paybill.number} />
            <CopyRow label="Account number" value={paybill.account} copy={paybill.account} />
            <CopyRow label="Exact amount" value={formatMoney(totalMinor)} copy={String(totalMinor / 100)} />
          </div>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
            <li>Open M-Pesa and choose <span className="text-fg">Lipa na M-Pesa</span>, then <span className="text-fg">Pay Bill</span>.</li>
            <li>Enter the Paybill number, account number and exact amount above.</li>
            <li>Check the name{paybill.name ? <> is <span className="text-fg">{paybill.name}</span></> : null}, then enter your M-Pesa PIN.</li>
            <li>Wait for the M-Pesa confirmation message.</li>
          </ol>
        </Card>
      )}
      <Card className="p-4 sm:p-5">
        <form action={action} className="space-y-4" noValidate>
          <h2 className="font-semibold">{lapsed ? "Already paid? Send your M-Pesa code" : "2. Send us your M-Pesa code"}</h2>
          {state.error && <Alert tone="danger">{state.error}</Alert>}
          <input type="hidden" name="reference" value={reference} />
          <input type="hidden" name="access" value={access ?? ""} />
          <Field label="M-Pesa code" htmlFor="mpesaCode" hint="Paste the code, e.g. SJK3H7QX2P, or the whole M-Pesa message.">
            <Textarea id="mpesaCode" name="mpesaCode" rows={2} required autoComplete="off" autoCapitalize="characters" spellCheck={false} defaultValue={state.values?.mpesaCode} />
          </Field>
          <SubmitButton full size="lg" pending={pending} pendingLabel="Sending…">I&apos;ve paid, check my payment</SubmitButton>
          <p className="text-center text-xs text-muted">Our team checks each payment by hand. Your tickets are released once it&apos;s confirmed.</p>
        </form>
      </Card>
      <p className="flex items-start justify-center gap-1.5 text-center text-xs text-subtle">
        <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span>TikoSoko will never ask for your M-Pesa PIN.</span>
      </p>
    </div>
  );
}

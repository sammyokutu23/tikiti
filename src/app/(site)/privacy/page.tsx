import type { ReactNode } from "react";

export const metadata = { title: "Privacy Policy", alternates: { canonical: "/privacy" } };

/** Who runs TikoSoko and where privacy requests go. */
const OPERATOR = "STONEBRIDGE INDUSTRIAL GROUP LIMITED";
const CONTACT_EMAIL = "stonebridge.industrial.group@gmail.com";
const UPDATED = "18 December 2026";

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="text-lg font-semibold">{title}</h2>
      <div className="space-y-2 text-sm leading-relaxed text-muted [&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:pl-5">{children}</div>
    </section>
  );
}

export default function PrivacyPage() {
  const email = <a href={`mailto:${CONTACT_EMAIL}`} className="font-medium text-fg underline">{CONTACT_EMAIL}</a>;
  return (
    <article className="mx-auto max-w-2xl space-y-8 px-4 pb-24 pt-10 sm:px-6 sm:pt-16">
      <header className="space-y-1">
        <h1 className="text-3xl font-bold tracking-tight">Privacy Policy</h1>
        <p className="text-sm text-muted">Last updated {UPDATED}</p>
      </header>
      <Part title="Who we are">
        <p>TikoSoko (www.tikosoko.com) is an event ticketing and ticket resale site in Kenya, run by {OPERATOR}. For anything about your personal data, email {email}.</p>
      </Part>
      <Part title="What we collect">
        <ul>
          <li>Your name, email address and phone number.</li>
          <li>Your bookings, tickets, entry check-ins and resale listings.</li>
          <li>Payment details: amounts, M-Pesa codes and the phone number used. We never ask for your M-Pesa PIN.</li>
          <li>Files you upload to resell a ticket: the ticket, your proof of purchase and an optional event banner.</li>
          <li>Technical information used to run and protect the site, such as your IP address and browser type.</li>
        </ul>
      </Part>
      <Part title="If you sign in with Google">
        <p>We receive your name, email address and profile picture from Google. We use them only to create your account and sign you in. We don&apos;t get access to your Gmail, contacts, files or Google password.</p>
      </Part>
      <Part title="How we use it">
        <p>To sell and deliver tickets, check payments, pay people who resell tickets, prevent fraud, send messages about your bookings and account, give support, and meet our legal duties. We don&apos;t sell your personal data.</p>
      </Part>
      <Part title="Who we share it with">
        <ul>
          <li>The organizer of an event you book, who needs attendee details to run it.</li>
          <li>The buyer of a ticket from another platform that you resell. They receive your ticket file, including any name on it.</li>
          <li>Companies that help us run the site: Clerk (sign-in), Supabase (database and images), Vercel (hosting), Resend (email) and OpenAI (reading uploaded resale tickets and receipts to check their details).</li>
          <li>OpenStreetMap and Unsplash, which receive your IP address when their maps or photos load on a page.</li>
          <li>Safaricom and our bank, to handle payments.</li>
          <li>Authorities, when the law requires it.</li>
        </ul>
      </Part>
      <Part title="Where it is kept">
        <p>Our database is in Ireland. Some of the companies above may also process data in other countries, including the United States.</p>
      </Part>
      <Part title="How long we keep it">
        <p>We keep your data for as long as we need it to provide the service, handle refunds and disputes, prevent fraud and meet legal duties such as keeping payment records.</p>
      </Part>
      <Part title="Cookies">
        <p>We use cookies needed for sign-in, checkout, your display settings and security. We don&apos;t use advertising cookies.</p>
      </Part>
      <Part title="Your rights">
        <p>You can ask to see, correct or delete your data, get a copy of it, or object to how we use it. Email {email}. We may need to keep some records by law. You can also complain to Kenya&apos;s Office of the Data Protection Commissioner at <a href="https://www.odpc.go.ke" className="underline">odpc.go.ke</a>.</p>
      </Part>
      <Part title="Changes">
        <p>If we change this policy, we&apos;ll post the new version here and update the date at the top.</p>
      </Part>
    </article>
  );
}

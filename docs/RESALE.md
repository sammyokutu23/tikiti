# Resale marketplace

Fans can resell tickets they can't use: tickets bought on TikoSoko, and tickets bought on other
platforms (Mookh, Ticketsasa, the organizer directly…). Code lives in `src/server/resale/`.

## Rules

| | TikoSoko ticket | Outside ticket |
|---|---|---|
| Goes live | Immediately | After an admin reviews the ticket file and proof of purchase |
| On sale | Seller's ticket is **revoked**, buyer gets a **new ticket** (new code + QR) | Buyer downloads the seller's ticket file |
| Seller payout | Instantly, the moment it sells (M-Pesa B2C) | Instantly, the moment it sells (M-Pesa B2C) |
| Buyer protection | Ticket can't be used twice (old QR scans as revoked); reports until 24 h after the event | Buyer can report a problem until 72 h after the event; an admin may refund them |

- **Price:** set freely by the seller (no cap), whole shillings, KES 50 to 220,000.
- **Fee:** the buyer pays the price + **10%**, rounded up to a whole shilling. The seller receives
  the full price. The organizer earns nothing on a resale and their reports are unaffected.
- **Payouts are instant:** when a resale booking is confirmed, a `resale.payout` job sends the
  asking price to the seller's M-Pesa over Daraja **B2C** (`src/server/resale/payouts.ts`,
  `src/server/payments/providers/daraja/b2c.ts`). M-Pesa posts the outcome to
  `/api/payments/b2c/result/{token}` (or `/timeout/{token}`), which marks the payout paid (with the
  B2C receipt) or failed. Set the `DARAJA_B2C_*` variables (see `.env.example`); without them payouts
  wait as "Waiting to send" for an admin to pay from the org portal and record the receipt.
- **Never paid twice:** a payout moves to `sending` with a fresh OriginatorConversationID *before*
  the request leaves. Only a definite rejection puts it back; a timeout or unreadable reply stays
  `sending` until M-Pesa's result arrives or an admin checks the portal ("Not sent (checked portal)").
- **Refund risk:** the seller is paid before the event, so a buyer refunded later (upheld report,
  event cancelled) is refunded at TikoSoko's cost. A payout that hasn't gone out yet is cancelled.

## How it plugs into bookings

A purchase is an ordinary `bookings` row with `resale_listing_id` set, so it reuses checkout,
M-Pesa (STK + reconciliation), the status page, refunds and emails unchanged:

- `createResaleCheckout` locks the listing and allows one live checkout per listing. No inventory
  is held (`inventory_state = released`), commission is 0, fees = the resale fee.
- `confirmBooking` hands resale bookings to `confirmResaleBooking`, which revokes and reissues
  (TikoSoko tickets), marks the listing sold and creates the held `resale_payouts` row. If the
  ticket can't be delivered (withdrawn, used, refunded, event over), it throws
  `InventoryUnavailableError`, and the payment is refunded automatically like a sold-out late payment.
- `refundBooking` cancels the seller's payout instead of writing organizer ledger entries.
- A partial unique index (`bookings_resale_confirmed_uq`) guarantees a listing sells once.
- Organizer reports and `reconcileOrganizer` exclude resale bookings. The reissued ticket still
  appears in the organizer's attendee list and scans normally.

## Outside tickets

- **Seller flow** (`/resale/sell`; the old `/resale/sell/outside` redirects there): upload ticket + proof → **Scan ticket details** (optional; an
  OpenAI vision model reads the file and fills the form, see `src/server/resale/scan.ts`, needs
  `OPENAI_API_KEY` + `OPENAI_SCAN_MODEL`; the button is hidden without them) → check details → set
  price → submit for review. Sellers can **withdraw from listings** at `/resale/mine` while pending or live.
- **Banner:** sellers can add an optional event banner when submitting, or at `/resale/mine` while the
  ticket is in review. Browsers shrink it to about 300 KB, and the server re-encodes it (which drops
  GPS metadata). It stays private until an admin lists the ticket under an outside event with "Use the
  seller's banner" ticked. Otherwise an AI banner is made. TikoSoko events keep the organizer's cover.
- **Admin flow** (`/admin/resale → Uploaded tickets`): each ticket has tabs *Uploaded ticket*,
  *Withdraw old details*, *Enter new details* and *List or reject*. Saving new details replaces the
  event/venue/date/type/platform/order/note (price and payout stay the seller's); the withdrawn
  version is kept in the audit log (`resale.details_replaced`) and shown on the card.

- Files are validated by their bytes (PDF/JPG/PNG/WebP, max 2 MB each) and stored in
  `resale_documents` (Postgres), **not** the public image bucket. `/api/resale/documents/[id]`
  serves them to admins, the seller, and (ticket file only) the buyer of a confirmed purchase.
- On approval the admin either links the listing to an existing TikoSoko event or creates an
  **outside event**: an `events` row with `is_external = true`, hidden from all public listings,
  owned by the system organizer profile `tikosoko-resale` (created on first use; its user has an
  `.invalid` email so nobody can sign in as it).

## Lifecycle

```
platform: active ──paid──▶ sold
external: pending_review ──approve──▶ active ──paid──▶ sold      pending_review ──reject──▶ rejected
active / pending_review ──seller withdraws──▶ cancelled
active / pending_review ──event over or cancelled, ticket used/refunded──▶ closed  (worker, every minute)

payout: held ──B2C request accepted──▶ sending ──result OK──▶ paid
                                               └─error / queue timeout──▶ failed ──admin: send again──▶ held
held | sending | failed ──admin records a manual receipt──▶ paid
held | failed ──buyer reports problem──▶ disputed ──admin: side with seller──▶ held (sent)
                                                  └─admin: refund buyer──▶ cancelled (booking refunded)
sending | paid ──buyer reports problem──▶ (status unchanged, report open) ──admin: refund buyer──▶ booking refunded, TikoSoko's cost
```

## Emails

`booking_confirmation` (buyer, TikoSoko ticket), `resale_purchase_confirmed` (buyer, outside
ticket), `resale_sold` (seller) and `resale_listing_reviewed` (seller, approved or rejected).

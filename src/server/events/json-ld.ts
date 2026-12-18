import { env } from "@/lib/env";
import type { PublicEventDetail } from "./queries";

/** schema.org Event data, so search engines can show the date, venue and prices. */
export function eventJsonLd({ event, organizer, ticketTypes }: PublicEventDetail) {
  const url = `${env.appUrl}/events/${event.slug}`;
  return {
    "@context": "https://schema.org",
    "@type": "Event",
    name: event.title,
    description: event.summary || event.description.slice(0, 300) || undefined,
    startDate: event.startsAt.toISOString(),
    endDate: event.endsAt.toISOString(),
    eventStatus: `https://schema.org/${event.status === "cancelled" ? "EventCancelled" : "EventScheduled"}`,
    eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode",
    url,
    image: event.coverImageUrl ? [new URL(event.coverImageUrl, env.appUrl).toString()] : undefined,
    location: {
      "@type": "Place",
      name: event.venueName,
      address: { "@type": "PostalAddress", streetAddress: event.venueAddress || undefined, addressLocality: event.city, addressCountry: "KE" },
    },
    organizer: { "@type": "Organization", name: organizer.displayName },
    offers:
      event.status === "cancelled"
        ? undefined
        : ticketTypes
            .filter((t) => t.saleState === "on_sale" || t.saleState === "sold_out")
            .map((t) => ({ "@type": "Offer", name: t.name, price: (t.priceMinor / 100).toFixed(2), priceCurrency: t.currency, availability: `https://schema.org/${t.saleState === "on_sale" ? "InStock" : "SoldOut"}`, url })),
  };
}

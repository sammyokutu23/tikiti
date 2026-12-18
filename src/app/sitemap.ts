import { and, eq, gt } from "drizzle-orm";
import type { MetadataRoute } from "next";
import { db } from "@/db";
import { events, organizerProfiles } from "@/db/schema";
import { env } from "@/lib/env";
import { publicEventWhere } from "@/server/events/queries";
import { marketplaceListings } from "@/server/resale/listings";

export const dynamic = "force-dynamic";

/** Public pages for search engines: upcoming events and tickets on sale right now. */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [upcoming, listings] = await Promise.all([
    db
      .select({ slug: events.slug, updatedAt: events.updatedAt })
      .from(events)
      .innerJoin(organizerProfiles, eq(organizerProfiles.id, events.organizerId))
      .where(and(publicEventWhere(), gt(events.endsAt, new Date())))
      .limit(5000),
    marketplaceListings({ limit: 1000 }),
  ]);
  return [
    ...["/", "/resale", "/resale/sell", "/organizer/apply", "/privacy"].map((p) => ({ url: `${env.appUrl}${p}` })),
    ...upcoming.map((e) => ({ url: `${env.appUrl}/events/${e.slug}`, lastModified: e.updatedAt })),
    ...listings.map(({ listing }) => ({ url: `${env.appUrl}/resale/${listing.reference}`, lastModified: listing.updatedAt })),
  ];
}

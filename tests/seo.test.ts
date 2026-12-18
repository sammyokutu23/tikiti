/** What search engines can see: only public, upcoming pages. */
import { eq } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import sitemap from "@/app/sitemap";
import { db } from "@/db";
import { events } from "@/db/schema";
import { eventJsonLd } from "@/server/events/json-ld";
import { getPublicEvent } from "@/server/events/queries";
import { makeEvent, makeOrganizer, resetDb } from "./helpers";

beforeEach(resetDb);
const make = async () => (await makeEvent((await makeOrganizer()).organizer.id, [{ name: "Regular", priceKes: 1000, capacity: 5 }])).event;

it("sitemap lists public upcoming events, not hidden or past ones", async () => {
  const [open, hidden, past] = [await make(), await make(), await make()];
  await db.update(events).set({ isHidden: true }).where(eq(events.id, hidden.id));
  await db.update(events).set({ startsAt: new Date(Date.now() - 7_200_000), endsAt: new Date(Date.now() - 3_600_000) }).where(eq(events.id, past.id));
  const urls = (await sitemap()).map((u) => u.url).join("\n");
  expect(urls).toContain(`/events/${open.slug}`);
  expect(urls).toContain("/privacy");
  expect(urls).not.toContain(hidden.slug);
  expect(urls).not.toContain(past.slug);
});

it("describes an event with its price in shillings", async () => {
  const ld = eventJsonLd((await getPublicEvent((await make()).slug))!);
  expect(ld["@type"]).toBe("Event");
  expect(ld.offers).toMatchObject([{ price: "1000.00", priceCurrency: "KES", availability: "https://schema.org/InStock" }]);
});

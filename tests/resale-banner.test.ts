/** Event banners that sellers upload with outside resale tickets. */
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { events, resaleDocuments } from "@/db/schema";
import { publishSellerBanner } from "@/server/resale/banner";
import { readResaleBanner } from "@/server/resale/documents";
import { approveExternalListing, createExternalListing, listingBannerIds, marketplaceListings, setListingBanner } from "@/server/resale/listings";
import { makeUser, resetDb } from "./helpers";

const image = (w = 1200, h = 525) => sharp({ create: { width: w, height: h, channels: 3, background: "#f25f3a" } });
const file = (b: Buffer, name = "poster.png") => new File([new Uint8Array(b)], name);
const local = (days: number, h = 0) => new Date(Date.now() + days * 86_400_000 + h * 3600_000).toISOString().slice(0, 16);
const doc = (name: string) => ({ filename: name, contentType: "image/png", data: Buffer.alloc(2000) });

async function submit(sellerId: string, withBanner = true) {
  const banner = withBanner ? await readResaleBanner(file(await image().png().toBuffer())) : null;
  return createExternalListing(
    { eventName: "Blankets & Wine", venue: "Ngong Racecourse", city: "Nairobi", startsAtLocal: local(10), ticketTypeName: "GA", platform: "Mookh", orderRef: "", note: "", priceKes: 3000, payoutPhone: "254711000222" },
    { ticket: doc("t.png"), proof: doc("r.png"), banner },
    sellerId,
  );
}
const approve = (id: string, adminId: string) =>
  approveExternalListing(id, { mode: "create", title: "Blankets & Wine", venue: "Ngong Racecourse", city: "Nairobi", category: "festival", startsAtLocal: local(10), endsAtLocal: local(10, 8) }, adminId);
const cover = async (id: string) => (await db.select().from(events).where(eq(events.id, id)))[0].coverImageUrl;

beforeEach(resetDb);

describe("reading the upload", () => {
  it("is optional, and removes photo metadata such as GPS", async () => {
    expect(await readResaleBanner(null)).toBeNull();
    const photo = await image(3000, 1500).withExif({ IFD0: { Copyright: "secret-owner" } }).jpeg().toBuffer();
    expect(photo.includes("secret-owner")).toBe(true);
    const out = (await readResaleBanner(file(photo)))!;
    expect(out.data.includes("secret-owner")).toBe(false);
    expect(await sharp(out.data).metadata()).toMatchObject({ format: "jpeg", width: 1600, height: 800 });
  });
  it("refuses PDFs, disguised and oversized files", async () => {
    await expect(readResaleBanner(file(Buffer.from("%PDF-1.7 hello"), "x.png"))).rejects.toThrow(/JPG, PNG or WebP/);
    await expect(readResaleBanner(file(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(500)]), "x.jpg"))).rejects.toThrow(/couldn't read/);
    await expect(readResaleBanner(file(Buffer.alloc(1024 * 1024 + 1)))).rejects.toThrow(/too large/);
  });
});

describe("publishing", () => {
  it("shows the seller's banner only after an admin uses it", async () => {
    const [seller, admin] = [await makeUser(), await makeUser("admin")];
    const l = await submit(seller.id);
    const id = (await listingBannerIds([l.id])).get(l.id)!;
    expect(await publishSellerBanner(l.id, id, admin)).toBe(false); // not approved yet
    const { eventId } = await approve(l.id, admin.id);
    expect(await cover(eventId)).toBeNull();
    expect(await publishSellerBanner(l.id, id, admin)).toBe(true);
    expect((await marketplaceListings())[0].event.coverImageUrl).toMatch(/^\/media\/events\/.+\.jpg$/);
    expect(await publishSellerBanner(l.id, id, admin)).toBe(false); // never replaces a cover
  });

  it("never publishes the ticket file, another listing's banner or one swapped after the admin looked", async () => {
    const [seller, admin] = [await makeUser(), await makeUser("admin")];
    const [a, b] = [await submit(seller.id), await submit(seller.id)];
    const ids = await listingBannerIds([a.id, b.id]);
    await setListingBanner(a.id, (await readResaleBanner(file(await image(800, 350).png().toBuffer())))!, seller.id);
    const { eventId } = await approve(a.id, admin.id);
    const [ticket] = (await db.select().from(resaleDocuments).where(eq(resaleDocuments.listingId, a.id))).filter((d) => d.purpose === "ticket");
    for (const wrong of [ticket.id, ids.get(b.id)!, ids.get(a.id)!]) expect(await publishSellerBanner(a.id, wrong, admin)).toBe(false);
    expect(await cover(eventId)).toBeNull();
  });
});

describe("adding a banner later", () => {
  it("works for the seller only, and only while in review", async () => {
    const [seller, other, admin] = [await makeUser(), await makeUser(), await makeUser("admin")];
    const l = await submit(seller.id, false);
    expect((await listingBannerIds([l.id])).size).toBe(0);
    const banner = (await readResaleBanner(file(await image().png().toBuffer())))!;
    await expect(setListingBanner(l.id, banner, other.id)).rejects.toThrow(/not found/);
    await setListingBanner(l.id, banner, seller.id);
    expect((await listingBannerIds([l.id])).size).toBe(1);
    await approve(l.id, admin.id);
    await expect(setListingBanner(l.id, banner, seller.id)).rejects.toThrow(/in review/);
  });
});

import sharp from "sharp";
import { UserError } from "@/lib/errors";
import { sniffImage } from "../storage";

/** Two files must fit in one request (Vercel caps bodies at 4.5 MB). */
export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;

/** Browsers shrink banners to about 300 KB first (see resale/banner-input.tsx). */
export const MAX_BANNER_BYTES = 1024 * 1024;

export type ResaleUpload = { filename: string; contentType: string; data: Buffer };

/** Accepts a ticket or receipt as JPG, PNG, WebP or PDF, identified by its bytes (never the declared type). */
export async function readResaleUpload(file: FormDataEntryValue | null, label: string): Promise<ResaleUpload> {
  if (!(file instanceof File) || file.size === 0) throw new UserError(`Attach the ${label}.`);
  if (file.size > MAX_DOCUMENT_BYTES) throw new UserError(`The ${label} is too large. Maximum size is 2 MB.`);
  const data = Buffer.from(await file.arrayBuffer());
  const image = sniffImage(data);
  const isPdf = data.subarray(0, 5).toString("latin1") === "%PDF-";
  if (!image && !isPdf) throw new UserError(`The ${label} must be a PDF, JPG, PNG or WebP file.`);
  const ext = image ? image.ext : "pdf";
  const base = file.name.replace(/\.[^.]*$/, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || label.replace(/\s+/g, "-");
  return { filename: `${base}.${ext}`, contentType: image ? image.mime : "application/pdf", data };
}

/**
 * Optional event banner. Re-encoding proves it's a real image and drops metadata
 * (phone photos carry GPS positions), because banners become public.
 */
export async function readResaleBanner(file: FormDataEntryValue | null): Promise<ResaleUpload | null> {
  if (!(file instanceof File) || file.size === 0) return null;
  if (file.size > MAX_BANNER_BYTES) throw new UserError("The banner is too large. Maximum size is 1 MB.");
  const data = Buffer.from(await file.arrayBuffer());
  if (!sniffImage(data)) throw new UserError("The banner must be a JPG, PNG or WebP image.");
  try {
    const out = await sharp(data, { limitInputPixels: 40_000_000 }).rotate().resize(1600, 1600, { fit: "inside", withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality: 82 }).toBuffer();
    return { filename: "banner.jpg", contentType: "image/jpeg", data: out };
  } catch {
    throw new UserError("We couldn't read the banner image. Try another file.");
  }
}

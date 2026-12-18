"use client";

import { useEffect, useRef, useState } from "react";
import { ImagePlus } from "lucide-react";
import { Button } from "@/components/ui";

/** Small enough that the ticket and proof (2 MB each) still fit in the same 4.5 MB request. */
const TARGET_BYTES = 300 * 1024;
const MAX_SIDE = 1600;

/** Shrinks a photo to a JPEG the server accepts. Null when the browser can't read it as an image. */
async function shrink(file: File): Promise<File | null> {
  try {
    const bmp = await createImageBitmap(file);
    let scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    for (let i = 0; i < 8; i++) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bmp.width * scale));
      canvas.height = Math.max(1, Math.round(bmp.height * scale));
      const g = canvas.getContext("2d");
      if (!g) return null;
      g.fillStyle = "#fff"; // transparent PNGs would turn black
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.82));
      if (!blob) return null;
      if (blob.size <= TARGET_BYTES) return new File([blob], "banner.jpg", { type: "image/jpeg" });
      scale *= 0.8;
    }
    return null;
  } catch {
    return null;
  }
}

/** Optional event poster for an outside ticket, with a preview cropped like the listing page. */
export function BannerInput({ id, required = false }: { id: string; required?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const clear = () => {
    if (input.current) input.current.value = "";
    setPreview(null);
  };
  // The form empties its file inputs after a failed submit: keep the preview honest.
  useEffect(() => {
    const form = input.current?.form;
    const onReset = () => setPreview(null);
    form?.addEventListener("reset", onReset);
    return () => form?.removeEventListener("reset", onReset);
  }, []);
  useEffect(() => () => {
    if (preview) URL.revokeObjectURL(preview);
  }, [preview]);

  async function onChange() {
    const el = input.current;
    const file = el?.files?.[0];
    setMsg(null);
    if (!el || !file) return setPreview(null);
    const small = await shrink(file);
    if (el.files?.[0] !== file) return; // another file was chosen meanwhile
    if (!small) {
      clear();
      return setMsg("We couldn't read that image. Choose a JPG, PNG or WebP.");
    }
    const dt = new DataTransfer();
    dt.items.add(small);
    el.files = dt.files;
    setPreview(URL.createObjectURL(small));
  }

  return (
    <div className="space-y-2">
      <label htmlFor={id} className="relative flex aspect-[16/7] cursor-pointer flex-col items-center justify-center gap-1.5 overflow-hidden rounded-3xl border border-dashed border-line-strong bg-surface-2 p-4 text-center hover:border-fg/40 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-fg">
        <input ref={input} id={id} name="bannerFile" type="file" accept="image/jpeg,image/png,image/webp" required={required} onChange={onChange} aria-describedby={`${id}-hint`} className="sr-only" />
        {preview ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={preview} alt="Your banner" className="absolute inset-0 size-full object-cover" />
        ) : (
          <>
            <ImagePlus className="size-7 text-muted" aria-hidden />
            <span className="text-sm font-semibold">Choose a banner</span>
            <span className="text-xs text-muted">A wide image works best</span>
          </>
        )}
      </label>
      {preview && <Button type="button" variant="ghost" size="sm" onClick={clear}>Remove banner</Button>}
      {msg && <p role="alert" className="text-xs text-danger">{msg}</p>}
      <p id={`${id}-hint`} className="text-xs text-muted">Use the event&apos;s poster. Everyone can see it, so never upload the ticket itself or show a QR code, barcode or ticket number.</p>
    </div>
  );
}

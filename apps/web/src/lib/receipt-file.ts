/**
 * Phone photos are often 5 to 12 MB, and the host refuses requests over 4.5 MB. A receipt stays readable at a
 * fraction of that, so a photo that is too large is redrawn smaller here, before it is sent. Files that fit are
 * sent untouched: the server recognises a receipt it has seen by its bytes. The exception is an iPhone's HEIC photo,
 * which can't be read or shown to a reviewer: it is always redrawn as a JPEG, where the browser can open it.
 */
import { isHeic } from "@ledgerline/core";

const MAX_BYTES = 4 * 1024 * 1024; // MAX_UPLOAD in apps/api/src/routes/expenses.ts
/** Longest side in pixels, and JPEG quality: tried in order until the file fits. */
const STEPS = [[2600, 0.85], [2000, 0.8], [1500, 0.7]] as const;

export async function fitForUpload(file: File): Promise<File> {
  const heic = isHeic(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
  if (file.size <= MAX_BYTES && !heic) return file;
  if (!heic && !file.type.startsWith("image/")) throw new Error("This file is over 4 MB. Attach a smaller PDF, or a photo of the receipt.");
  const image = await createImageBitmap(file).catch(() => null); // applies the photo's own rotation
  if (!image && heic) throw new Error("This is an iPhone HEIC photo, and this browser can't open it. Save it as a JPEG, or attach a screenshot of it.");
  if (!image) throw new Error("This photo is over 4 MB and your browser can't shrink it. Save it as a JPEG, or attach a smaller one.");
  try {
    for (const [side, quality] of STEPS) {
      const scale = Math.min(1, side / Math.max(image.width, image.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) break;
      ctx.fillStyle = "#fff"; // JPEG has no transparency; a clear background would turn black
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", quality));
      if (blob && blob.size <= MAX_BYTES) return new File([blob], `${file.name.replace(/\.[^.]+$/, "")}.jpg`, { type: "image/jpeg" });
    }
  } finally {
    image.close();
  }
  throw new Error("This photo is too large to send. Attach a smaller one.");
}

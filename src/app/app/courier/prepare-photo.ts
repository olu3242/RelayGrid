import { MAX_PHOTO_BYTES } from "@/domains/evidence/photo";

const STORABLE = ["image/jpeg", "image/png", "image/webp", "image/heic"];
const STEPS: [edge: number, quality: number][] = [[2560, 0.85], [2048, 0.8], [1600, 0.7], [1280, 0.6]];

/**
 * A photo that fits the upload limit. One that already fits is returned untouched; a larger one is redrawn as a smaller JPEG,
 * upright, without its embedded metadata (capture time and location are recorded separately). The evidence hash is of the result.
 */
export async function preparePhoto(file: File): Promise<File> {
  if (file.size <= MAX_PHOTO_BYTES && STORABLE.includes(file.type)) return file;
  let image: ImageBitmap;
  try { image = await createImageBitmap(file, { imageOrientation: "from-image" }); }
  catch { throw new Error("This photo is too large or in a format this browser cannot shrink. Take it as a JPEG, or at a lower resolution."); }
  try {
    for (const [edge, quality] of STEPS) {
      const scale = Math.min(1, edge / Math.max(image.width, image.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.width * scale)); canvas.height = Math.max(1, Math.round(image.height * scale));
      const g = canvas.getContext("2d");
      if (!g) break;
      g.fillStyle = "#fff"; g.fillRect(0, 0, canvas.width, canvas.height);   // JPEG has no transparency
      g.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", quality));
      if (blob && blob.size <= MAX_PHOTO_BYTES) return new File([blob], file.name.replace(/\.[^.]*$/, "") + ".jpg", { type: "image/jpeg" });
    }
  } finally { image.close(); }
  throw new Error("This photo could not be made small enough. Take it again at a lower resolution.");
}

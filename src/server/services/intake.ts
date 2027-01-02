import type Anthropic from "@anthropic-ai/sdk";
import { cleanOrders, INTAKE_SYSTEM, MAX_TEXT, ReadOrders, type IntakeItem } from "@/domains/ai/intake";
import { MAX_PHOTO_BYTES } from "@/domains/evidence/photo";
import { sniffType } from "../adapters/storage";
import { AiUnavailable, askFor, type AiFeature } from "./ai";

export type Source = { text: string } | { file: Buffer };
const today = (now: Date) => now.toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Orders out of a pasted message, a PDF or a photo. The source is read once and kept nowhere; the result waits for a person. */
export async function readOrders(src: Source, who: { user: string; org: string | null; feature?: AiFeature }, now = new Date()): Promise<{ source: "text" | "pdf" | "photo"; items: IntakeItem[] }> {
  let block: Anthropic.ContentBlockParam, source: "text" | "pdf" | "photo" = "text", plain: string | null = null;
  if ("text" in src) {
    plain = src.text.trim();
    if (plain.length < 10) throw new Error("Paste the message first.");
    if (plain.length > MAX_TEXT) throw new Error("That message is too long. Paste only the part with the orders.");
    block = { type: "text", text: `<message>\n${plain.replaceAll("</message>", "")}\n</message>` };
  } else {
    if (src.file.length > MAX_PHOTO_BYTES) throw new Error("Files can be up to 3 MB.");
    const data = src.file.toString("base64"), image = sniffType(src.file);
    if (src.file.subarray(0, 5).toString("latin1") === "%PDF-") { source = "pdf"; block = { type: "document", source: { type: "base64", media_type: "application/pdf", data } }; }
    else if (image && image !== "image/heic") { source = "photo"; block = { type: "image", source: { type: "base64", media_type: image, data } }; }
    else throw new Error("Upload a PDF, or a JPEG, PNG or WebP photo.");
  }
  const read = await askFor({ feature: who.feature ?? "intake", agent: "CLARA", user: who.user, org: who.org, system: INTAKE_SYSTEM, format: ReadOrders, maxTokens: 8_000, effort: "low",
    ...(source === "pdf" ? { attachment: "pdf" as const } : source === "photo" ? { attachment: "image" as const } : {}),
    messages: [{ role: "user", content: [block, { type: "text", text: `The message arrived on ${today(now)}, San Antonio time. List its delivery orders.` }] }] });
  const items = cleanOrders(read.orders, plain);
  if (!items.length && who.feature !== "evaluation") throw new AiUnavailable("No delivery order was found in that.");
  return { source, items };
}

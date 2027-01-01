"use server";
import { act, num, str } from "@/server/action";
import { asUser } from "@/server/auth";

/** B130: the owner takes one suggestion. Speed and time at the door set prices and pay, so they only make a draft. */
export async function takeSuggestion(f: FormData) {
  return act("/app/week", async () => {
    const r = await asUser(async (q) => (await q<{ r: string }>("select public.take_suggestion($1, $2, $3) r", [str(f, "key"), num(f, "value"), str(f, "reason")]))[0]!.r);
    return r === "draft" ? "A draft of the price list is ready. Compare it in Settings before you put it in force." : "Saved. New bookings use it at once.";
  });
}

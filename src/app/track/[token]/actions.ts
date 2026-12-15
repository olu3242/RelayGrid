"use server";
import { act, str, num } from "@/server/action";
import { withAnon } from "@/server/db";
import { enforce } from "@/server/rate-limit";

export async function feedback(f: FormData) {
  const token = str(f, "token");
  return act(`/track/${encodeURIComponent(token)}`, async () => {
    await enforce(["feedback_token", token]);
    await withAnon((q) => q("select public.submit_delivery_feedback($1, $2, $3)", [token, num(f, "rating"), str(f, "comment") || null]));
    return "Thank you — your feedback was sent to the merchant.";
  });
}

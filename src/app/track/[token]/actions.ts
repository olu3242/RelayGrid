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

/** B91: shown to the courier and the merchant, never shown back through the link. */
export async function leaveNote(f: FormData) {
  const token = str(f, "token");
  return act(`/track/${encodeURIComponent(token)}`, async () => {
    await enforce(["recipient_note_token", token]);
    await withAnon((q) => q("select public.submit_recipient_note($1, $2)", [token, str(f, "note")]));
    return "Your note was sent to the courier.";
  });
}

/** B107: also covers later deliveries to the same address or number. */
export async function stopUpdates(f: FormData) {
  const token = str(f, "token");
  return act(`/track/${encodeURIComponent(token)}`, async () => {
    await enforce(["recipient_note_token", token]);
    await withAnon((q) => q("select public.stop_recipient_updates($1)", [token]));
    return "You will not get more messages about deliveries from Ziplogistics.";
  });
}

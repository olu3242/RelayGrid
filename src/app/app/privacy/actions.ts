"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";

export async function requestErasure(f: FormData) {
  return act("/app/privacy", async () => {
    if (f.get("confirm") !== "on") throw new Error("Tick the box to confirm you want your personal data erased.");
    await asUser((q) => q("select public.request_erasure($1)", [str(f, "reason") || null]));
    return "Erasure request received. RelayGrid reviews it within 45 days and tells you what was erased and what the law requires us to keep.";
  });
}

export async function decideErasure(f: FormData) {
  return act("/app/privacy", async () => {
    const approve = str(f, "decision") === "approve";
    await asUser((q) => q("select public.decide_erasure($1, $2, $3)", [str(f, "id"), approve, str(f, "note")]));
    return approve ? "Erasure completed (audited). Delete the account in the authentication provider to finish." : "Request refused with your note (audited).";
  });
}

"use server";
import { act, str, num } from "@/server/action";
import { asUser } from "@/server/auth";

const P = "/app/crm";

export async function addProspect(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.create_prospect($1)", [JSON.stringify({
      business_name: str(f, "business_name"), contact_name: str(f, "contact_name") || null, contact_email: str(f, "contact_email") || null,
      postal_code: str(f, "postal_code") || null, est_daily_orders: num(f, "est_daily_orders"), category: str(f, "category") || null,
      consent_to_contact: f.get("consent") === "on", source: "manual",
    })]));
    return "Prospect added.";
  });
}

export async function advance(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.advance_prospect($1, $2, $3, $4)", [str(f, "id"), str(f, "stage"), str(f, "note") || null, str(f, "org") || null]));
    return `Moved to ${str(f, "stage").replace("_", " ")}.`;
  });
}

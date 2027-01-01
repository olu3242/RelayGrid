"use server";
import { act, num, str } from "@/server/action";
import { withAnon } from "@/server/db";
import { clientAddress, enforce, requestHeaders } from "@/server/rate-limit";

/** B133: a business applies. A person at HQ decides; the answer is the same for an address we already know. */
export async function apply(f: FormData) {
  return act(`/apply?zip=${encodeURIComponent(str(f, "postal_code"))}`, async () => {
    await enforce(["interest_ip", clientAddress(await requestHeaders())]);
    await withAnon((q) => q("select public.submit_merchant_application($1)", [JSON.stringify({
      business_name: str(f, "business_name"), contact_name: str(f, "contact_name"), contact_email: str(f, "contact_email"), contact_phone: str(f, "contact_phone"), pickup_address: str(f, "pickup_address"),
      postal_code: str(f, "postal_code"), category: str(f, "category") || null, est_daily_orders: num(f, "est_daily_orders"), consent_to_contact: f.get("consent") === "on" })]));
    return "Thank you. We have your application. A person will read it and contact you.";
  });
}

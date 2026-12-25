"use server";
import { act, str, num } from "@/server/action";
import { dbErrorMessage, withAnon, withService } from "@/server/db";
import { myWorkspaces, PERSONA_ROUTES } from "@/server/workspaces";
import { asUser, cookieJar, signInLocal, signOut } from "@/server/auth";
import { INVITE_COOKIE } from "@/server/invite";
import { redirect } from "next/navigation";
import { withFlash } from "@/lib/flash";
import { clientAddress, enforce, requestHeaders } from "@/server/rate-limit";

export async function checkCoverage(f: FormData) {
  const zip = str(f, "postal_code");
  return act(`/?zip=${encodeURIComponent(zip)}#coverage`, async () => {
    if (!/^\d{5}$/.test(zip)) throw new Error("Enter a 5-digit ZIP code.");
    await enforce(["coverage_ip", clientAddress(await requestHeaders())]);
    const [r] = await withAnon((q) => q<{ serviceable: boolean; territory_name: string | null }>("select * from public.check_service_availability($1)", [zip]));
    return r?.serviceable ? `Good news — ${zip} is inside our ${r.territory_name} pilot area.` : `${zip} is outside the current pilot area. Leave your details and we'll tell you when we expand.`;
  });
}

export async function submitInterest(f: FormData) {
  return act("/#interest", async () => {
    await enforce(["interest_ip", clientAddress(await requestHeaders())]);
    await withAnon((q) => q("select public.submit_merchant_interest($1)", [JSON.stringify({
      business_name: str(f, "business_name"), contact_name: str(f, "contact_name"), contact_email: str(f, "contact_email"), contact_phone: str(f, "contact_phone"),
      postal_code: str(f, "postal_code"), category: str(f, "category") || null, est_daily_orders: num(f, "est_daily_orders"), message: str(f, "message"),
      consent_to_contact: f.get("consent") === "on",
    })]));
    return "Thanks — we received your details. A founder will reach out personally (no automated marketing).";
  });
}

export async function signIn(f: FormData) {
  const ok = await signInLocal(str(f, "email"));
  if (!ok) redirect("/signin?error=" + encodeURIComponent("No active local account with that email."));
  redirect("/app");
}

export async function doSignOut() {
  await signOut();
  redirect("/");
}

/** B22 organization switching: only to a workspace the caller actually holds; recorded in identity history. */
export async function switchOrganization(f: FormData) {
  const org = str(f, "org");
  const { target, s } = await asUser(async (q, s) => ({ s, target: (await myWorkspaces(q)).find((x) => x.enabled && x.organization_id === org) }));
  if (!target) redirect("/app?error=" + encodeURIComponent("You are not a member of that organization."));
  await withService(null, (q) => q("select public.record_identity_event($1, 'org_switched', $2, $3, $4)", [s.sub, s.mode, s.aal, JSON.stringify({ organization_id: org, persona: target.persona })]));
  redirect(`${PERSONA_ROUTES[target.persona]?.[0]?.href ?? "/app"}?org=${encodeURIComponent(org)}`);
}

/** B58: the invitee, signed in with the invited email, redeems the one-time code; the database checks email, expiry and revocation. */
export async function acceptInvitation(f: FormData) {
  const code = str(f, "code");
  try {
    if (code.length < 16) throw new Error("Enter the full invitation code.");
    await asUser((q) => q("select public.accept_invitation($1)", [code]));
  } catch (e) {
    redirect(withFlash(str(f, "back") === "/app/join" ? "/app/join" : "/app/disabled", "error", dbErrorMessage(e)));
  } finally {
    (await cookieJar()).delete(INVITE_COOKIE);               // used or refused: never keep sending the person back to it
  }
  redirect("/app");
}

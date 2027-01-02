"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { inviteLink } from "@/server/invite";
import { ADD, TEAM_ROLES, type AddKey } from "@/domains/onboarding/steps";

const P = "/app/onboard";
const SEND = "No email is sent: give them this one-time link, good for seven days:";

/** Every role starts here. The database requires an HQ owner or administrator in a two-factor session, and audits it. */
export async function addSomeone(f: FormData) {
  const key = str(f, "add") as AddKey, known = Object.hasOwn(ADD, key);
  return act(known ? `${P}?add=${key}` : P, async () => {
    if (!known) throw new Error("Choose who you are adding.");
    if (key === "merchant" || key === "fleet") {
      const r = await asUser((q) => q<{ r: { invitation_token: string } }>("select public.create_partner_organization($1, $2, $3) r", [str(f, "name"), key, str(f, "email")]));
      return `${str(f, "name")} added. ${SEND} ${inviteLink(r[0]!.r.invitation_token)}`;
    }
    const role = key === "merchant_team" || key === "fleet_team" ? str(f, "role") : key;
    if ((key === "merchant_team" || key === "fleet_team") && !TEAM_ROLES[key].some(([r]) => r === role)) throw new Error("Choose what they do.");
    const [t] = await asUser((q) => q<{ t: string }>("select public.invite_person($1, $2, $3) t", [str(f, "org"), str(f, "email"), role]));
    return `Invitation created. ${SEND} ${inviteLink(t!.t)}`;
  });
}

/** A lost or expired link, or a wrong address: the earlier link stops working. */
export async function newLink(f: FormData) {
  return act(P, async () => {
    const [t] = await asUser((q) => q<{ t: string }>("select public.invite_person($1, $2, $3, $4) t", [str(f, "org"), str(f, "email"), str(f, "role"), str(f, "invitation") || null]));
    return `New link made; an earlier one no longer works. ${SEND} ${inviteLink(t!.t)}`;
  });
}
export async function withdraw(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.withdraw_invitation($1)", [str(f, "invitation")])); return "Invitation withdrawn. Its link no longer works."; });
}

/** B72: organization identity review (WF01/WF05). Platform staff, privileged session; audited with the note. */
export async function verifyOrganization(f: FormData) {
  return act(P, async () => {
    const status = str(f, "status");
    if (!["verified", "rejected", "pending"].includes(status)) throw new Error("Choose an outcome.");
    if (str(f, "note").length < 5) throw new Error("Write what you checked (5 characters or more).");
    await asUser((q) => q("select public.set_organization_verification($1, $2, $3)", [str(f, "org"), status, str(f, "note")]));
    return { verified: "Business approved.", rejected: "Business turned down.", pending: "Noted. It stays on the list." }[status]!;
  });
}

/** Records a manual document/insurance review. This is a person's attestation, not a provider check (BLK-004). */
export async function verifyCourier(f: FormData) {
  return act(P, async () => {
    const doc = str(f, "document"), ins = str(f, "insurance"), ok = ["verified", "rejected", "pending", "expired"];
    if (!ok.includes(doc) || !ok.includes(ins)) throw new Error("Choose document and insurance outcomes.");
    await asUser((q) => q("select public.set_courier_verification($1, $2, $3, $4::date, 'manual')", [str(f, "user"), doc, ins, str(f, "expires") || null]));
    return "Review recorded.";
  });
}
export async function courierStatus(f: FormData) {
  return act(P, async () => {
    const status = str(f, "status");
    if (!["active", "inactive", "suspended"].includes(status)) throw new Error("Choose a status.");
    await asUser((q) => q("select public.set_courier_status($1, $2, $3)", [str(f, "user"), status, str(f, "reason")]));
    return status === "active" ? "Courier activated." : `Courier ${status}.`;
  });
}

"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";

const P = "/app/hq";

// B68: the database checks that the caller holds one of the item's recovery roles (or is its assignee) and audits the action
export async function acknowledgeIntervention(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.acknowledge_intervention($1, $2)", [str(f, "id"), str(f, "note")]));
    return "Acknowledged and assigned to you.";
  });
}

export async function resolveIntervention(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.resolve_intervention($1, $2)", [str(f, "id"), str(f, "note")]));
    return "Resolved. If the condition still holds, the next refresh opens it again.";
  });
}

export async function assignIntervention(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.assign_intervention($1, $2, $3)", [str(f, "id"), str(f, "user"), str(f, "note")]));
    return "Assigned.";
  });
}

/** B72: organization identity review (WF01/WF05). Platform staff, privileged session; audited with the note. */
export async function verifyOrganization(f: FormData) {
  return act(P, async () => {
    const status = str(f, "status");
    if (!["verified", "rejected", "pending"].includes(status)) throw new Error("Choose a verification outcome.");
    if (str(f, "note").length < 5) throw new Error("Add a note (5+ characters) describing what was checked.");
    await asUser((q) => q("select public.set_organization_verification($1, $2, $3)", [str(f, "org"), status, str(f, "note")]));
    return `Organization ${status}.`;
  });
}

/** Records a manual document/insurance review. This is a person's attestation, not a provider check (BLK-004). */
export async function verifyCourier(f: FormData) {
  return act(P, async () => {
    const doc = str(f, "document"), ins = str(f, "insurance");
    const ok = ["verified", "rejected", "pending", "expired"];
    if (!ok.includes(doc) || !ok.includes(ins)) throw new Error("Choose document and insurance outcomes.");
    await asUser((q) => q("select public.set_courier_verification($1, $2, $3, $4::date, 'manual')", [str(f, "user"), doc, ins, str(f, "expires") || null]));
    return "Verification recorded (manual review).";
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

/** WF01/WF05: HQ owner/admin creates a merchant or fleet organization and its owner invitation. No email is sent; HQ delivers the code. */
export async function createPartner(f: FormData) {
  return act(P, async () => {
    const kind = str(f, "kind");
    if (!["merchant", "fleet"].includes(kind)) throw new Error("Choose merchant or fleet.");
    const r = await asUser((q) => q<{ r: { invitation_token: string } }>("select public.create_partner_organization($1, $2, $3) r", [str(f, "name"), kind, str(f, "email")]));
    return `Organization created (unverified). Give the owner this one-time code to enter at /app/disabled after signing in with that email: ${r[0]!.r.invitation_token}`;
  });
}

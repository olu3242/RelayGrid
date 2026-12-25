"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { inviteLink } from "@/server/invite";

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
    return `Organization created (unverified). No email is sent; give the owner this one-time link: ${inviteLink(r[0]!.r.invitation_token)}`;
  });
}

/** B83 (WF24): founder continuity controls. The database enforces owner + privileged session; designation needs an existing
 * platform dispatcher/admin with MFA. Nothing here claims a backup operator is staffed. */
export async function continuityControl(f: FormData) {
  return act(P, async () => {
    const op = str(f, "op");
    if (op === "designate") {
      const days = Math.max(1, Math.min(180, Number(str(f, "days")) || 30));
      const resp = f.getAll("responsibility").filter((x): x is string => typeof x === "string");
      await asUser((q) => q("select public.designate_backup_operator($1, $2, now() + make_interval(days => $3), $4)", [str(f, "user"), resp, days, str(f, "reason")]));
      return `Backup operator designated for ${days} day(s). Run a handover drill with them before relying on it.`;
    }
    if (op === "revoke") {
      await asUser((q) => q("select public.revoke_backup_operator($1, $2)", [str(f, "id"), str(f, "reason")]));
      return "Designation revoked.";
    }
    if (op === "declare") {
      const hours = Math.max(1, Math.min(336, Number(str(f, "hours")) || 24));
      const id = (await asUser((q) => q<{ id: string }>("select public.declare_founder_unavailable(now() + make_interval(hours => $1), $2, $3)::text id",
        [hours, str(f, "reason"), f.get("drill") === "on"])))[0]!.id;
      const s = (await asUser((q) => q<{ status: string }>("select status from public.continuity_handovers where id = $1", [id])))[0]!.status;
      return s === "unstaffed" ? "Absence recorded. No backup operator is staffed: new on-demand intake is paused until you restore operations."
                               : "Absence recorded. The backup operator has been asked (in-app) to complete the checklist and acknowledge.";
    }
    if (op === "restore") {
      await asUser((q) => q("select public.restore_founder_operations($1, $2)", [str(f, "id"), str(f, "note")]));
      return "Operations restored; delegations ended and intake reopened.";
    }
    if (op === "intake") {
      const pause = str(f, "pause") === "1";
      await asUser((q) => q("select public.set_intake_paused($1, $2)", [pause, str(f, "reason")]));
      return pause ? "New on-demand intake paused." : "Intake reopened.";
    }
    throw new Error("Unknown continuity action.");
  });
}

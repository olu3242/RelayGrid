"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { requirePlatformRole } from "@/server/guards";
import { dailyBriefing, type CommandCenterExtended } from "@/domains/economics/briefing";
import { writeBriefing } from "@/server/services/drafts";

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

/** The day's figures as a few sentences, kept with today's date. The list it is written from stays on the page beside it. */
export async function summarize() {
  return act(P, async () => {
    const user = await requirePlatformRole(["owner", "admin"]);
    const { cc, x, day } = await asUser(async (q) => (await q<{ cc: { orders: Record<string, number>; finance_today_cents: Record<string, number>; targets: { monthly_income_target_cents: number } }; x: CommandCenterExtended; day: string }>(
      "select public.command_center() cc, public.command_center_extended() x, (now() at time zone 'America/Chicago')::date::text \"day\""))[0]!);
    await writeBriefing(dailyBriefing(x, { delivered: cc.orders.delivered_today!, revenueCents: cc.finance_today_cents.revenue!, incomeTargetCents: cc.targets.monthly_income_target_cents }), { user }, day);
    return "Summary written. Check it against the list below.";
  });
}

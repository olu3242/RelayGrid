"use server";
import { act, str } from "@/server/action";
import { asUser } from "@/server/auth";
import { inviteLink } from "@/server/invite";
import { TEAM, type TeamPersona } from "./team-roles";

const team = (f: FormData) => {
  const k = str(f, "team") as TeamPersona;
  if (!Object.hasOwn(TEAM, k)) throw new Error("Unknown team.");
  return TEAM[k];
};
const back = (f: FormData) => (str(f, "team") === "fleet" ? "/app/fleet" : "/app/hq");

/** B98: switch a member's access off or on. Not your own, never the last owner; needs a reason and a privileged session (enforced in SQL). */
export async function memberStatus(f: FormData) {
  return act(str(f, "team") === "fleet" ? "/app/fleet" : "/app/settings", async () => {
    const status = str(f, "status");
    if (!["active", "suspended"].includes(status)) throw new Error("Choose suspend or restore.");
    await asUser((q) => q("select public.set_member_status($1, $2, $3, $4)", [str(f, "org"), str(f, "user"), status, str(f, "reason")]));
    return status === "active" ? "Access restored." : "Access suspended.";
  });
}

/** Couriers and staff join by invitation. The database requires an owner/admin of the organization and a privileged session. */
export async function inviteMember(f: FormData) {
  return act(back(f), async () => {
    const role = str(f, "role");
    if (!team(f).roles.some((r) => r === role)) throw new Error("Choose a role.");
    const token = await asUser(async (q) => (await q<{ t: string }>("select public.create_invitation($1, $2, $3, 7) t", [str(f, "org"), str(f, "email"), role]))[0]!.t);
    return `Invitation created (valid 7 days, shown once). No email is sent; give them this link: ${inviteLink(token)}`;
  });
}
export async function revokeMemberInvite(f: FormData) {
  return act(back(f), async () => { await asUser((q) => q("select public.revoke_invitation($1)", [str(f, "id")])); return "Invitation revoked."; });
}

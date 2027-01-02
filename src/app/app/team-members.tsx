import { asUser } from "@/server/auth";
import { personaOfRole } from "@/lib/personas";
import { Button, Card, PersonaBadge, StatusBadge, Table } from "../_ui/ui";
import { memberStatus } from "./team-actions";

/** B98: who has access to a platform or fleet organization, and switching that access off and on. The database refuses your own row and the last owner. */
export async function TeamMembers({ team, org, className }: { team: "hq" | "fleet"; org: string; className?: string }) {
  const { rows, me } = await asUser(async (q, s) => ({ me: s.sub, rows: await q<{ user_id: string; display_name: string; email: string; role: string; status: string }>(
    "select user_id::text, display_name, email, role, status from public.org_members($1)", [org]) }));
  return (
    <Card title="Team" className={className} label="recorded">
      <Table label="Team" head={["Member", "Email", "Role", "Access", "Change"]} rows={rows.map((m) => [m.display_name, m.email, <PersonaBadge key="r" persona={personaOfRole(m.role) ?? team}>{m.role}</PersonaBadge>, <StatusBadge key="s" s={m.status} />,
        m.user_id === me ? "you" : <form key="f" action={memberStatus} className="flex min-w-64 flex-wrap items-center gap-2">
          <input type="hidden" name="team" value={team} /><input type="hidden" name="org" value={org} /><input type="hidden" name="user" value={m.user_id} />
          <input name="reason" required minLength={5} placeholder="reason" aria-label={`Reason for ${m.email}`} className="w-40" />
          <Button name="status" value={m.status === "active" ? "suspended" : "active"} variant={m.status === "active" ? "danger" : "ghost"}>{m.status === "active" ? "Suspend access" : "Restore access"}</Button></form>])} />
      <p className="mt-2 text-xs text-quiet">Suspending takes effect on the person&apos;s next click. Their past work stays on record.</p>
    </Card>
  );
}

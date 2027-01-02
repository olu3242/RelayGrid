import { asUser } from "@/server/auth";
import { Button, Card, StatusBadge, Table, when } from "../_ui/ui";
import { inviteMember, revokeMemberInvite } from "./team-actions";
import { TEAM, type TeamPersona } from "./team-roles";

/** Open invitations and the invite form for a fleet organization (owner/admin; enforced in SQL). HQ invites from the Onboarding page. */
export async function TeamInvites({ team, org, className }: { team: TeamPersona; org: string; className?: string }) {
  const rows = await asUser((q) => q<{ id: string; email: string; role: string; expires_at: Date; expired: boolean }>(
    "select id::text, email, role, expires_at, expires_at <= now() expired from public.invitations where organization_id = $1 and accepted_at is null and revoked_at is null order by created_at desc limit 20", [org]));
  return (
    <Card title={TEAM[team].title} className={className} label="recorded">
      <Table label="Open invitations" head={["Email", "Role", "Expires", "State", ""]} empty="No open invitations." rows={rows.map((i) => [i.email, i.role, when(i.expires_at),
        <StatusBadge key="s" s={i.expired ? "expired" : "pending"} />,
        <form key="r" action={revokeMemberInvite}><input type="hidden" name="team" value={team} /><input type="hidden" name="id" value={i.id} /><Button variant="ghost">Revoke</Button></form>])} />
      <form action={inviteMember} className="mt-3 flex flex-wrap items-end gap-2">
        <input type="hidden" name="team" value={team} /><input type="hidden" name="org" value={org} />
        <label>Invitee email<input name="email" type="email" required /></label>
        <label>Role<select name="role" defaultValue="courier">{TEAM[team].roles.map((r) => <option key={r} value={r}>{r}</option>)}</select></label>
        <Button>Create invitation</Button>
      </form>
      <p className="mt-2 text-xs text-cloud/45">A courier can receive offers only after they save a vehicle profile and Ziplogistics records their document and insurance review and activates them.</p>
    </Card>
  );
}

import { asUser } from "@/server/auth";
import { myWorkspaces } from "@/server/workspaces";
import { Badge, Button, Card, Flash, PageHeader } from "../../_ui/ui";
import { acceptInvitation } from "../../actions";

// Accounts whose only workspaces are disabled (e.g. territory operators while D-003 keeps territory commercialization off).
export default async function Disabled({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const ws = await asUser((q) => myWorkspaces(q));
  const off = ws.filter((w) => !w.enabled);
  return (
    <>
      <PageHeader title="Workspace not available" subtitle="Your account is signed in, but none of your workspaces are enabled in this pilot."><Badge tone="warn">disabled</Badge></PageHeader>
      <Flash sp={sp} />
      <Card title="Accept an invitation" label="recorded">
        <form action={acceptInvitation} className="flex flex-wrap items-end gap-2">
          <label>Invitation code<input name="code" required minLength={16} autoComplete="off" /></label>
          <Button>Join organization</Button>
        </form>
        <p className="mt-2 text-xs text-cloud/50">The code works once, only for the email address it was issued to, and only before it expires or is revoked.</p>
      </Card>
      <Card title="Your memberships" label="recorded">
        <ul className="space-y-2 text-sm">
          {off.length === 0 ? <li className="text-cloud/60">No organization memberships yet. Ask Ziplogistics operations for an invitation.</li> :
            off.map((w) => <li key={`${w.organization_id}-${w.role}`}><strong>{w.organization_name}</strong> · {w.role} · {w.persona === "territory" ? "Territory operator mode is disabled for the San Antonio pilot (D-003): no territory sales, licensing or independent dispatch." : "This workspace is disabled."}</li>)}
        </ul>
      </Card>
      <p className="mt-4 text-sm text-cloud/60">You can still book and track your own deliveries as a customer: <a className="text-signal underline-offset-4 hover:underline" href="/app/customer">My deliveries</a>.</p>
    </>
  );
}

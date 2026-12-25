import { asUser } from "@/server/auth";
import { myWorkspaces } from "@/server/workspaces";
import { Badge, Card, PageHeader } from "../../_ui/ui";

// Accounts whose only workspaces are disabled (e.g. territory operators while D-003 keeps territory commercialization off).
export default async function Disabled() {
  const ws = await asUser((q) => myWorkspaces(q));
  const off = ws.filter((w) => !w.enabled);
  return (
    <>
      <PageHeader title="Workspace not available" subtitle="Your account is signed in, but none of your workspaces are enabled in this pilot."><Badge tone="warn">disabled</Badge></PageHeader>
      <Card title="Your memberships" label="recorded">
        <ul className="space-y-2 text-sm">
          {off.length === 0 ? <li className="text-cloud/60">No organization memberships yet. Ask RelayGrid operations for an invitation.</li> :
            off.map((w) => <li key={`${w.organization_id}-${w.role}`}><strong>{w.organization_name}</strong> · {w.role} · {w.persona === "territory" ? "Territory operator mode is disabled for the San Antonio pilot (D-003): no territory sales, licensing or independent dispatch." : "This workspace is disabled."}</li>)}
        </ul>
      </Card>
      <p className="mt-4 text-sm text-cloud/60">You can still book and track your own deliveries as a customer: <a className="text-signal underline-offset-4 hover:underline" href="/app/customer">My deliveries</a>.</p>
    </>
  );
}

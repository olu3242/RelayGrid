import type { Q } from "./db";

export interface Workspace { organization_id: string | null; organization_name: string | null; organization_kind: string | null; role: string | null; persona: string; enabled: boolean }
export const myWorkspaces = (q: Q) => q<Workspace>("select organization_id::text, organization_name, organization_kind, role, persona, enabled from public.my_workspaces()");

export const PERSONA_ROUTES: Record<string, { href: string; label: string }[]> = {
  hq: [{ href: "/app/hq", label: "Command center" }, { href: "/app/economics", label: "Founder economics" }, { href: "/app/simulator", label: "Pilot simulator" }, { href: "/app/network", label: "Network" },
       { href: "/app/agents", label: "Agents" }, { href: "/app/crm", label: "Merchant CRM" }, { href: "/app/readiness", label: "Readiness" }, { href: "/app/health", label: "System health" }],
  operations: [{ href: "/app/ops", label: "Operations" }, { href: "/app/agents", label: "Agents" }, { href: "/app/crm", label: "Merchant CRM" }, { href: "/app/health", label: "System health" }],
  finance: [{ href: "/app/finance", label: "Finance" }, { href: "/app/economics", label: "Founder economics" }, { href: "/app/simulator", label: "Pilot simulator" }],
  merchant: [{ href: "/app/merchant", label: "Deliveries" }],
  courier: [{ href: "/app/courier", label: "Courier" }],
  fleet: [{ href: "/app/fleet", label: "Fleet" }],
  customer: [{ href: "/app/customer", label: "My deliveries" }],
};

export function navFor(ws: Workspace[]) {
  const seen = new Set<string>(); const out: { href: string; label: string }[] = [];
  for (const w of ws.filter((x) => x.enabled)) for (const r of PERSONA_ROUTES[w.persona] ?? []) if (!seen.has(r.href)) { seen.add(r.href); out.push(r); }
  return out;
}

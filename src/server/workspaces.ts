import type { Q } from "./db";
import { PERSONAS, isPersona } from "@/lib/personas";

export interface Workspace { organization_id: string | null; organization_name: string | null; organization_kind: string | null; role: string | null; persona: string; enabled: boolean }
export const myWorkspaces = (q: Q) => q<Workspace>("select organization_id::text, organization_name, organization_kind, role, persona, enabled from public.my_workspaces()");

export const PERSONA_ROUTES: Record<string, { href: string; label: string }[]> = {
  // HQ owners/admins hold the operations and finance commands in SQL; a founder starting alone needs both pages.
  hq: [{ href: "/app/hq", label: "Command center" }, { href: "/app/assistant", label: "Assistant" }, { href: "/app/onboard", label: "Onboarding" }, { href: "/app/pilot", label: "Today" }, { href: "/app/insights", label: "Insights" }, { href: "/app/week", label: "Weekly report" }, { href: "/app/ops", label: "Operations" }, { href: "/app/hours", label: "Courier hours" }, { href: "/app/zones", label: "Delivery zones" }, { href: "/app/orders", label: "Orders" }, { href: "/app/finance", label: "Finance" }, { href: "/app/economics", label: "Founder economics" }, { href: "/app/simulator", label: "Pilot simulator" }, { href: "/app/network", label: "Network" },
       { href: "/app/agents", label: "Agents" }, { href: "/app/crm", label: "Merchant CRM" }, { href: "/app/readiness", label: "Readiness" }, { href: "/app/health", label: "System health" },
       { href: "/app/workflows", label: "Workflows" }, { href: "/app/audit", label: "Audit trail" }, { href: "/app/settings", label: "Settings" }],
  operations: [{ href: "/app/ops", label: "Operations" }, { href: "/app/assistant", label: "Assistant" }, { href: "/app/hours", label: "Courier hours" }, { href: "/app/zones", label: "Delivery zones" }, { href: "/app/orders", label: "Orders" }, { href: "/app/agents", label: "Agents" }, { href: "/app/crm", label: "Merchant CRM" }, { href: "/app/workflows", label: "Workflows" }, { href: "/app/health", label: "System health" }],
  finance: [{ href: "/app/finance", label: "Finance" }, { href: "/app/assistant", label: "Assistant" }, { href: "/app/insights", label: "Insights" }, { href: "/app/week", label: "Weekly report" }, { href: "/app/orders", label: "Orders" }, { href: "/app/economics", label: "Founder economics" }, { href: "/app/simulator", label: "Pilot simulator" }],
  merchant: [{ href: "/app/merchant", label: "Deliveries" }, { href: "/app/orders", label: "Orders" }, { href: "/app/connect", label: "Connect your system" }],
  courier: [{ href: "/app/courier", label: "Courier" }],
  fleet: [{ href: "/app/fleet", label: "Fleet" }],
  customer: [{ href: "/app/customer", label: "My deliveries" }],
};

/** The menu group of a page of our own staff. Everyone else has few pages: theirs stand under their own name. */
const GROUPS: Record<string, string[]> = { Home: ["hq", "assistant", "pilot", "onboard"], Deliveries: ["ops", "orders", "hours", "zones", "network"], Money: ["finance", "economics", "simulator"], Reports: ["insights", "week"],
  Growth: ["crm"], Automation: ["agents", "workflows"], System: ["settings", "health", "audit", "readiness"] };
const groupOf = (persona: string, href: string) => (["hq", "operations", "finance"].includes(persona) && Object.keys(GROUPS).find((g) => GROUPS[g]!.includes(href.slice(5)))) || (persona === "customer" ? "My parcels" : isPersona(persona) ? PERSONAS[persona] : "More");

export function navFor(ws: Workspace[]) {
  const seen = new Set<string>(); const out: { href: string; label: string; group: string; persona: string }[] = [];
  for (const w of ws.filter((x) => x.enabled)) for (const r of PERSONA_ROUTES[w.persona] ?? []) if (!seen.has(r.href)) { seen.add(r.href); out.push({ ...r, group: groupOf(w.persona, r.href), persona: w.persona }); }
  return out;
}

/** Every persona-owned route prefix. A signed-in user may open one only if one of their enabled personas lists it. */
export const GUARDED_ROUTES = [...new Set(Object.values(PERSONA_ROUTES).flat().map((r) => r.href))];
export function routeAllowed(ws: Workspace[], pathname: string): boolean {
  const owner = GUARDED_ROUTES.filter((h) => pathname === h || pathname.startsWith(`${h}/`)).sort((a, b) => b.length - a.length)[0];
  if (!owner) return true;                                  // /app, /app/disabled and other shared pages
  return navFor(ws).some((n) => n.href === owner);
}

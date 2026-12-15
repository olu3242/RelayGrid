import { asUser } from "@/server/auth";
import { headers } from "next/headers";
import { myWorkspaces, navFor, routeAllowed } from "@/server/workspaces";
import { NavLink, Button } from "../_ui/ui";
import { doSignOut, switchOrganization } from "../actions";
import { SignOutCleanup } from "./sign-out-cleanup";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const { ws, email } = await asUser(async (q, s) => ({ ws: await myWorkspaces(q), email: s.email }));
  const nav = navFor(ws);
  // Route guard: data is already RLS-scoped, but a workspace a persona does not hold is not rendered at all.
  const pathname = (await headers()).get("x-rg-pathname") ?? "/app";
  const allowed = routeAllowed(ws, pathname);
  const orgs = ws.filter((w) => w.enabled && w.organization_id && w.organization_name);
  return (
    <div className="grid min-h-dvh grid-cols-[minmax(0,1fr)] md:grid-cols-[230px_minmax(0,1fr)]">
      <aside className="border-b border-cloud/10 p-4 md:border-b-0 md:border-r">
        <div className="font-display px-3 pb-4 text-lg font-bold">Relay<span className="text-signal">Grid</span></div>
        <nav className="flex gap-1 overflow-x-auto md:block md:space-y-1">{nav.map((n) => <NavLink key={n.href} href={n.href}>{n.label}</NavLink>)}
          <NavLink href="/app/privacy">Privacy & data</NavLink></nav>
        <div className="mt-6 hidden border-t border-cloud/10 px-3 pt-4 text-xs text-cloud/50 md:block">
          <div className="truncate">{email}</div>
          {orgs.length > 1 ? (
            <ul className="mt-2 space-y-1" aria-label="Switch organization">
              {orgs.map((w) => (
                <li key={w.organization_id}><form action={switchOrganization}><input type="hidden" name="org" value={w.organization_id!} />
                  <button type="submit" className="w-full truncate rounded-md px-2 py-1 text-left hover:bg-cloud/10">{w.organization_name} · {w.role}</button></form></li>))}
            </ul>
          ) : <div className="mt-1">{orgs.map((w) => `${w.organization_name} · ${w.role}`).join(", ")}</div>}
          <SignOutCleanup action={doSignOut}><Button variant="ghost" type="submit">Sign out</Button></SignOutCleanup>
        </div>
        <div className="mt-4 hidden rounded-lg border border-amber-300/20 bg-amber-300/5 p-3 text-[11px] text-amber-200/80 md:block">
          Pilot safeguards: dispatch, payments and notifications run in simulation / capture mode.
        </div>
      </aside>
      <main className="grid-bg min-w-0 p-4 md:p-8">{allowed ? children : (
        <div role="alert" className="glass max-w-xl rounded-2xl p-6">
          <h1 className="font-display text-2xl font-semibold">This workspace is not available to you</h1>
          <p className="mt-2 text-sm text-cloud/70">This workspace belongs to a role you do not hold. Use the navigation to open your own workspaces.</p>
        </div>)}</main>
    </div>
  );
}

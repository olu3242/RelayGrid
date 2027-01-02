import { asUser } from "@/server/auth";
import { myWorkspaces, navFor } from "@/server/workspaces";
import { NavLink, Button } from "../_ui/ui";
import { doSignOut, switchOrganization } from "../actions";
import { SignOutCleanup } from "./sign-out-cleanup";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const { ws, email, hosted, aal } = await asUser(async (q, s) => ({ ws: await myWorkspaces(q), email: s.email, hosted: s.mode === "supabase", aal: s.aal }));
  const needsMfa = hosted && aal !== "aal2" && ws.some((w) => w.enabled && (["owner", "admin"].includes(w.role ?? "") || ["operations", "finance"].includes(w.persona)));
  const nav = navFor(ws);
  // The route guard is in template.tsx: layouts persist across client navigations, templates are rendered for each one.
  const orgs = ws.filter((w) => w.enabled && w.organization_id && w.organization_name);
  return (
    <div className="grid min-h-dvh grid-cols-[minmax(0,1fr)] grid-rows-[auto_1fr] md:grid-rows-1 md:grid-cols-[230px_minmax(0,1fr)]">
      <a href="#main" className="sr-only z-50 rounded-lg bg-signal px-4 py-2 font-semibold text-carbon focus:not-sr-only focus:fixed focus:left-3 focus:top-3">Skip to content</a>
      <aside className="border-b border-cloud/10 p-4 md:border-b-0 md:border-r">
        <div className="font-display px-3 pb-4 text-lg font-bold">Zip<span className="text-signal">logistics</span></div>
        <nav aria-label="Workspaces" className="flex gap-1 overflow-x-auto md:block md:space-y-1">
          {[...nav, { href: "/app/account", label: "Account" }, { href: "/app/privacy", label: "Privacy & data" }].map((n) =>
            <NavLink key={n.href} href={n.href}>{n.label}</NavLink>)}</nav>
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-cloud/10 px-3 pt-3 text-xs text-cloud/60 md:mt-6 md:block md:pt-4">
          <div className="min-w-0 truncate">{email}</div>
          {orgs.length > 1 ? (
            <ul className="flex w-full flex-wrap gap-1 md:mt-2 md:block md:space-y-1" aria-label="Switch organization">
              {orgs.map((w) => (
                <li key={w.organization_id}><form action={switchOrganization}><input type="hidden" name="org" value={w.organization_id!} />
                  <button type="submit" className="w-full truncate rounded-md px-2 py-1 text-left hover:bg-cloud/10">{w.organization_name} · {w.role}</button></form></li>))}
            </ul>
          ) : <div className="md:mt-1">{orgs.map((w) => `${w.organization_name} · ${w.role}`).join(", ")}</div>}
          <div className="ml-auto md:mt-2 md:ml-0"><SignOutCleanup action={doSignOut}><Button variant="ghost" type="submit">Sign out</Button></SignOutCleanup></div>
        </div>
        <div className="mt-4 hidden rounded-lg border border-amber-300/20 bg-amber-300/5 p-3 text-[11px] text-amber-200/80 md:block">
          Pilot safeguards: dispatch, payments and notifications run in simulation / capture mode.
        </div>
      </aside>
      <main id="main" tabIndex={-1} className="grid-bg min-w-0 p-4 outline-none md:p-8">
        {needsMfa && <p className="mb-4 rounded-lg border border-amber-300/20 bg-amber-300/5 p-3 text-sm text-amber-200/90">Some of your actions need two-factor verification. <a className="font-semibold text-signal underline-offset-4 hover:underline" href="/auth/mfa">Verify now</a></p>}
        {children}</main>
    </div>
  );
}

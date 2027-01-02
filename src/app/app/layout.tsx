import { asUser } from "@/server/auth";
import { myWorkspaces, navFor } from "@/server/workspaces";
import { cookies } from "next/headers";
import { VIEW_COOKIE, type View } from "@/lib/view";
import { isPersona } from "@/lib/personas";
import { AppFrame } from "../_ui/app-frame";
import { NavLink, Button, PersonaBadge } from "../_ui/ui";
import { Logo } from "../_ui/logo";
import { doSignOut, switchOrganization } from "../actions";
import { SignOutCleanup } from "./sign-out-cleanup";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const { ws, email, hosted, aal } = await asUser(async (q, s) => ({ ws: await myWorkspaces(q), email: s.email, hosted: s.mode === "supabase", aal: s.aal }));
  const needsMfa = hosted && aal !== "aal2" && ws.some((w) => w.enabled && (["owner", "admin"].includes(w.role ?? "") || ["operations", "finance"].includes(w.persona)));
  const nav = navFor(ws);
  // The route guard is in template.tsx: layouts persist across client navigations, templates are rendered for each one.
  const orgs = ws.filter((w) => w.enabled && w.organization_id && w.organization_name);
  const view: View = (await cookies()).get(VIEW_COOKIE)?.value === "all" ? "all" : "compact";
  return (
    <AppFrame items={nav} view={view} logo={<Logo />}
      profile={<>
        <div className="truncate px-3 pt-1 text-xs text-quiet">{email}</div>
        {orgs.length > 1 ? (
          <ul className="mt-1 space-y-0.5" aria-label="Switch organization">
            {orgs.map((w) => (
              <li key={w.organization_id}><form action={switchOrganization}><input type="hidden" name="org" value={w.organization_id!} />
                <button type="submit" className="flex min-h-11 w-full flex-wrap items-center gap-2 rounded-lg px-3 py-1 text-left text-sm hover:bg-cloud/10">{w.organization_name} · {w.role}{isPersona(w.persona) && <PersonaBadge persona={w.persona} />}</button></form></li>))}
          </ul>
        ) : <div className="px-3 pb-1 text-xs text-quiet">{orgs.map((w) => `${w.organization_name} · ${w.role}`).join(", ")}</div>}
        <NavLink href="/app/account">Account</NavLink><NavLink href="/app/privacy">Privacy & data</NavLink>
        <div className="p-2"><SignOutCleanup action={doSignOut}><Button variant="ghost" type="submit">Sign out</Button></SignOutCleanup></div></>}
      foot={<div className="mt-4 rounded-lg border border-amber-300/20 bg-amber-300/5 p-3 text-2xs text-amber-200/80">
        Pilot safeguards: dispatch, payments and notifications run in simulation / capture mode.</div>}>
      {needsMfa && <p className="mb-4 rounded-lg border border-amber-300/20 bg-amber-300/5 p-3 text-sm text-amber-200/90">Some of your actions need two-factor verification. <a className="font-semibold text-accent underline-offset-4 hover:underline" href="/auth/mfa">Verify now</a></p>}
      {children}
    </AppFrame>
  );
}

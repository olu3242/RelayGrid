import { asUser } from "@/server/auth";
import { myWorkspaces, navFor } from "@/server/workspaces";
import { NavLink, Button } from "../_ui/ui";
import { doSignOut } from "../actions";
import { SignOutCleanup } from "./sign-out-cleanup";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const { ws, email } = await asUser(async (q, s) => ({ ws: await myWorkspaces(q), email: s.email }));
  const nav = navFor(ws);
  return (
    <div className="grid min-h-dvh md:grid-cols-[230px_1fr]">
      <aside className="border-b border-cloud/10 p-4 md:border-b-0 md:border-r">
        <div className="font-display px-3 pb-4 text-lg font-bold">Relay<span className="text-signal">Grid</span></div>
        <nav className="flex gap-1 overflow-x-auto md:block md:space-y-1">{nav.map((n) => <NavLink key={n.href} href={n.href}>{n.label}</NavLink>)}</nav>
        <div className="mt-6 hidden border-t border-cloud/10 px-3 pt-4 text-xs text-cloud/50 md:block">
          <div className="truncate">{email}</div>
          <div className="mt-1">{ws.filter((w) => w.organization_name).map((w) => `${w.organization_name} · ${w.role}`).join(", ")}</div>
          <SignOutCleanup action={doSignOut}><Button variant="ghost" type="submit">Sign out</Button></SignOutCleanup>
        </div>
        <div className="mt-4 hidden rounded-lg border border-amber-300/20 bg-amber-300/5 p-3 text-[11px] text-amber-200/80 md:block">
          Pilot safeguards: dispatch, payments and notifications run in simulation / capture mode.
        </div>
      </aside>
      <main className="grid-bg min-w-0 p-4 md:p-8">{children}</main>
    </div>
  );
}

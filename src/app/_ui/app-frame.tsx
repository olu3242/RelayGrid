"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { PERSONAS, isPersona, personaOf } from "@/lib/personas";
import { VIEW_COOKIE, type View } from "@/lib/view";
import { NavLink } from "./nav-link";
import { ViewProvider, useView } from "./view";

export interface NavItem { href: string; label: string; group: string; persona: string }
const FLAT = 4;                                                         // so few pages need no groups

/** The signed-in frame: whose workspace this is (name and colour), the grouped menu, and the person's own menu. */
export function AppFrame({ items, view, logo, profile, foot, children }: { items: NavItem[]; view: View; logo: ReactNode; profile: ReactNode; foot: ReactNode; children: ReactNode }) {
  const path = usePathname(), persona = personaOf(items, path), [now, setNow] = useState(view), [menu, setMenu] = useState<string | null>(null);
  const here = items.find((i) => path === i.href || path.startsWith(`${i.href}/`))?.label ?? (path.startsWith("/app/privacy") ? "Privacy & data" : path.startsWith("/app/account") ? "Account" : "Menu");
  const flip = () => { const next = now === "all" ? "compact" : "all"; document.cookie = `${VIEW_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`; sessionStorage.removeItem("rg:folds"); setNow(next); location.reload(); };
  const open = menu === path;                                            // another page closes it
  return (
    <ViewProvider value={now}>
      <div data-persona={persona ?? undefined} className="grid min-h-dvh grid-cols-[minmax(0,1fr)] grid-rows-[auto_1fr] md:grid-cols-[240px_minmax(0,1fr)] md:grid-rows-1">
        <noscript><style>{"#app-menu{display:block!important}button[aria-controls=app-menu]{display:none!important}"}</style></noscript>
        <a href="#main" className="sr-only z-50 rounded-lg bg-accent px-4 py-2 font-semibold text-carbon focus:not-sr-only focus:fixed focus:left-3 focus:top-3">Skip to content</a>
        <aside className="sticky top-0 z-30 border-b border-cloud/10 bg-carbon/90 px-4 py-3 backdrop-blur-md md:max-h-dvh md:overflow-y-auto md:border-r md:border-b-0 md:p-4">
          <div className="persona-line" aria-hidden="true" />
          <div className="flex items-center justify-between gap-3 md:px-3">{logo}
            <button type="button" aria-expanded={open} aria-controls="app-menu" onClick={() => setMenu(open ? null : path)} className="inline-flex min-h-11 max-w-[50%] items-center gap-2 rounded-full border border-cloud/25 px-4 text-sm font-semibold md:hidden">
              <span className="h-2 w-2 shrink-0 rounded-full bg-accent" aria-hidden="true" /><span className="truncate"><span className="sr-only">Menu, now on </span>{here}</span><span className={`fold-mark m-0! ${open ? "is-open" : ""}`} aria-hidden="true" /></button></div>
          <div id="app-menu" className={`app-menu ${open ? "block" : "hidden"} max-h-[calc(100dvh-5rem)] overflow-y-auto md:block md:max-h-none md:overflow-visible`}>
            {persona && isPersona(persona) && <p className="mt-3 inline-flex items-center gap-2 rounded-full bg-accent/12 px-3 py-1 text-xs font-semibold text-accent md:mx-3"><span className="h-2 w-2 rounded-full bg-accent" aria-hidden="true" />{PERSONAS[persona]}</p>}
            <nav aria-label="Workspaces" className="mt-3 space-y-1"><Groups items={items} path={path} /></nav>
            <ProfileMenu>{profile}
              <button type="button" onClick={flip} className="block min-h-11 w-full rounded-lg px-3 text-left text-sm text-soft hover:bg-cloud/5 hover:text-cloud">{now === "all" ? "Show less on each page" : "Show everything on each page"}</button></ProfileMenu>
            <div className="hidden md:block">{foot}</div>
          </div>
        </aside>
        <main id="main" tabIndex={-1} className="grid-bg min-w-0 p-4 outline-none md:p-8">{children}</main>
      </div>
    </ViewProvider>
  );
}

function Groups({ items, path }: { items: NavItem[]; path: string }) {
  const all = useView() === "all", names = [...new Set(items.map((i) => i.group))], [chosen, setChosen] = useState<Record<string, boolean>>({});
  const on = (i: NavItem) => path === i.href || path.startsWith(`${i.href}/`), link = (i: NavItem) => <NavLink key={i.href} href={i.href}>{i.label}</NavLink>;
  if (items.length <= FLAT && new Set(items.map((i) => i.persona)).size < 2) return <>{items.map(link)}</>;
  return <>{names.map((g) => {
    const mine = items.filter((i) => i.group === g), current = mine.some(on);
    if (mine.length < 2) return <div key={g} data-persona={mine[0]!.persona}>{mine.map(link)}</div>;
    const open = chosen[g] ?? (all || current);
    return <details key={g} className="nav-group" data-persona={mine[0]!.persona} open={open} onToggle={(e) => { const v = e.currentTarget.open; if (v !== open) setChosen((c) => ({ ...c, [g]: v })); }}>
      <summary className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg px-3 text-sm font-semibold text-soft hover:bg-cloud/5 hover:text-cloud">
        <span className={`h-1.5 w-1.5 rounded-full ${current ? "bg-accent" : "bg-cloud/30"}`} aria-hidden="true" />{g}<span className="fold-mark" aria-hidden="true" /></summary>
      <div className="nav-items ml-4 space-y-0.5 border-l border-cloud/12 pb-1 pl-2">{mine.map(link)}</div></details>;
  })}</>;
}

/** Opens over the page on a wide screen, in line inside the phone menu. Escape, a click elsewhere or a chosen page closes it. */
function ProfileMenu({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDetailsElement>(null), path = usePathname();
  useEffect(() => { if (box.current) box.current.open = false; }, [path]);
  useEffect(() => {
    const close = (e: Event) => {
      const m = box.current; if (!m?.open) return;
      if (e instanceof KeyboardEvent) { if (e.key === "Escape") { m.open = false; m.querySelector("summary")?.focus(); } } else if (e.target instanceof Node && !m.contains(e.target)) m.open = false;
    };
    document.addEventListener("keydown", close); document.addEventListener("click", close);
    return () => { document.removeEventListener("keydown", close); document.removeEventListener("click", close); };
  }, []);
  return <details ref={box} className="nav-group mt-3 border-t border-cloud/10 pt-3">
    <summary className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg px-3 text-sm font-semibold text-soft hover:bg-cloud/5 hover:text-cloud"><span aria-hidden="true" className="h-6 w-6 rounded-full bg-accent/20 text-center text-xs leading-6 text-accent">●</span>My account<span className="fold-mark" aria-hidden="true" /></summary>
    <div className="nav-items mt-1 rounded-xl border border-cloud/12 bg-cloud/[0.04] p-2">{children}</div></details>;
}

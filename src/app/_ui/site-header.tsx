"use client";
import { useEffect, useRef, useState } from "react";

const LINKS = [["how", "How it works"], ["proof", "Photo proof"], ["business", "For merchants"], ["coverage", "Coverage"], ["faq", "FAQ"]] as const;

/** The navbar of every public page: it stays on top, marks the section being read, and folds into a menu on small screens. Works without scripts. */
export function SiteHeader({ enter: [to, name], join = "/#interest", joinLabel = "Join the pilot", children }: { enter: [string, string]; join?: string; joinLabel?: string; children: React.ReactNode }) {
  const menu = useRef<HTMLDetailsElement>(null), [here, setHere] = useState<string | null>(null);
  useEffect(() => {
    const seen = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) setHere(e.target.id); else setHere((h) => (h === e.target.id ? null : h)); }, { rootMargin: "-45% 0px -50%" });
    for (const [id] of LINKS) { const el = document.getElementById(id); if (el) seen.observe(el); }
    const close = (e: Event) => {
      const m = menu.current; if (!m?.open) return;
      if (e instanceof KeyboardEvent) { if (e.key === "Escape") { m.open = false; m.querySelector("summary")?.focus(); } }
      else if (e.target instanceof Node && (!m.contains(e.target) || (e.target instanceof Element && e.target.closest("a")))) m.open = false;
    };
    document.addEventListener("keydown", close); document.addEventListener("click", close);
    return () => { seen.disconnect(); document.removeEventListener("keydown", close); document.removeEventListener("click", close); };
  }, []);
  const links = LINKS.map(([id, name]) => <a key={id} href={`/#${id}`} aria-current={here === id ? "location" : undefined}>{name}</a>);
  return (
    <header className="znav"><a className="zskip" href="#content">Skip to content</a>
      <div className="zw">{children}
        <nav className="zlinks" aria-label="Main">{links}</nav>
        <div className="zacts"><a className="zsignin" href={to}>{name}</a><a className="zjoin" href={join}>{joinLabel}</a>
          <details className="zmenu" ref={menu}><summary><span className="zbars" aria-hidden="true" />Menu</summary>
            <nav aria-label="Menu">{links}<a href={to}>{name}</a><a href={join}>{joinLabel}</a></nav></details></div>
      </div>
    </header>
  );
}

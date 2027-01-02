"use client";
import { Children, useCallback, useEffect, useRef, useState, type ReactNode } from "react";

/** One row that is swiped, scrolled or stepped through. Arrows and count show only when something is out of view. It never moves by itself. */
export function Carousel({ label, children, item = "basis-full md:basis-[calc(50%-0.375rem)]", grid = "" }: { label: string; children: ReactNode; item?: string; grid?: string }) {
  const box = useRef<HTMLUListElement>(null), items = Children.toArray(children), [at, setAt] = useState({ first: 0, last: 0, more: false });
  const look = useCallback(() => {
    const el = box.current; if (!el) return;
    const view = el.getBoundingClientRect(), seen = [...el.children].map((c) => c.getBoundingClientRect()).flatMap((r, i) => (r.left >= view.left - 4 && r.right <= view.right + 4 ? [i] : []));
    const next = { first: seen[0] ?? 0, last: seen.at(-1) ?? 0, more: el.scrollWidth > el.clientWidth + 4 };
    setAt((old) => (old.first === next.first && old.last === next.last && old.more === next.more ? old : next));
  }, []);
  useEffect(() => { const el = box.current; if (!el) return; const o = new ResizeObserver(look); o.observe(el); return () => o.disconnect(); }, [look, items.length]);
  const go = (by: number) => {
    const el = box.current, to = el?.children[by > 0 ? Math.min(at.last + 1, items.length - 1) : Math.max(at.first - 1, 0)]; if (!el || !to) return;
    const a = to.getBoundingClientRect(), b = el.getBoundingClientRect();
    el.scrollBy({ left: by > 0 ? a.right - b.right : a.left - b.left, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };
  const arrow = "grid h-11 w-11 place-items-center rounded-full border border-cloud/25 text-lg transition hover:bg-cloud/10 disabled:opacity-40";
  return (
    <div role="group" aria-roledescription="carousel" aria-label={label} className="min-w-0">
      {/* focusable, so the arrow keys scroll it */}
      <ul ref={box} onScroll={look} tabIndex={at.more ? 0 : -1} aria-label={label} className={`carousel flex snap-x snap-mandatory gap-3 overflow-x-auto rounded-xl focus-visible:outline-2 focus-visible:outline-accent ${grid}`}>
        {items.map((c, i) => <li key={i} className={`min-w-0 shrink-0 snap-start ${item}`}>{c}</li>)}</ul>
      {at.more && <div className="mt-3 flex items-center justify-between gap-3">
        <span aria-live="polite" className="text-xs text-quiet">{at.first === at.last ? at.first + 1 : `${at.first + 1}–${at.last + 1}`} of {items.length}</span>
        <div className="flex gap-2"><button type="button" className={arrow} aria-label={`Previous: ${label}`} disabled={at.first === 0} onClick={() => go(-1)}><span aria-hidden="true">←</span></button>
          <button type="button" className={arrow} aria-label={`Next: ${label}`} disabled={at.last >= items.length - 1} onClick={() => go(1)}><span aria-hidden="true">→</span></button></div></div>}
    </div>
  );
}

"use client";
import { useId, useSyncExternalStore, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { useView } from "./view";

// What this person opened or closed on this visit. Every form sends them back to a rebuilt page, and that must not fold what they work in.
const KEY = "rg:folds";
let memory: Record<string, boolean> | null = null;
const listeners = new Set<() => void>();
const folds = () => { if (!memory) try { memory = JSON.parse(sessionStorage.getItem(KEY) ?? "{}") as Record<string, boolean>; } catch { memory = {}; } return memory; };
function remember(key: string, open: boolean) {
  memory = { ...folds(), [key]: open };
  try { sessionStorage.setItem(KEY, JSON.stringify(memory)); } catch { /* private window: this page only */ }
  listeners.forEach((l) => l());
}
const listen = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** A part of a page that opens and closes. Native <details>: works before and without scripts, with the keyboard and with find-in-page. */
export function Fold({ name, closed = false, summary, children, className = "" }: { name: string; closed?: boolean; summary: ReactNode; children: ReactNode; className?: string }) {
  const key = `${usePathname()}|${name}`, all = useView() === "all";
  const chosen = useSyncExternalStore(listen, () => folds()[key], () => undefined), open = chosen ?? (all || !closed);
  return (
    <details className={`fold ${className}`} open={open} onToggle={(e) => { const now = e.currentTarget.open; if (now !== open) remember(key, now); }}>
      <summary>{summary}<span className="fold-mark" aria-hidden="true" /></summary>
      <div className="fold-body">{children}</div>
    </details>
  );
}

/** The rows after the first few wait behind one line. */
export function MoreRows({ rows, count, noun = "more" }: { rows: ReactNode; count: number; noun?: string }) {
  const all = useView() === "all";
  const id = useId(), key = `${usePathname()}|rows|${id}`, open = useSyncExternalStore(listen, () => folds()[key], () => undefined) ?? all;
  return <>
    <tbody hidden={!open} id={id}>{rows}</tbody>
    <tbody><tr className="border-t border-cloud/[0.07]"><td colSpan={99} className="pt-2"><button type="button" aria-expanded={open} aria-controls={id} onClick={() => remember(key, !open)}
      className="inline-flex min-h-9 items-center rounded-lg px-2 text-xs font-semibold text-accent hover:bg-cloud/5">{open ? "Show fewer" : `Show ${count} ${noun}`}</button></td></tr></tbody></>;
}

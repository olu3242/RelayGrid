import Link from "next/link";
import type { ReactNode } from "react";
import { formatUsd } from "@/lib/money";

export const usd = (c: number | string | null | undefined) => (c === null || c === undefined ? "—" : formatUsd(Number(c)));

export function Card({ title, children, actions, label, className = "" }: { title?: ReactNode; children: ReactNode; actions?: ReactNode; label?: DataKind; className?: string }) {
  return (
    <section className={`glass rise min-w-0 rounded-2xl p-5 ${className}`}>
      {(title || actions) && (
        <header className="mb-4 flex items-center justify-between gap-3">
          <h2 className="font-display text-sm font-semibold uppercase tracking-wider text-cloud/80">{title}</h2>
          <div className="flex items-center gap-2">{label && <DataLabel kind={label} />}{actions}</div>
        </header>
      )}
      {children}
    </section>
  );
}

export function Stat({ label, value, hint, tone = "default" }: { label: string; value: ReactNode; hint?: ReactNode; tone?: "default" | "good" | "warn" | "bad" }) {
  const c = { default: "text-cloud", good: "text-signal", warn: "text-amber-300", bad: "text-rose-400" }[tone];
  return (
    <div className="rounded-xl border border-cloud/10 bg-cloud/[0.03] p-4">
      <div className="text-xs uppercase tracking-wider text-cloud/55">{label}</div>
      <div className={`font-display mt-1 text-2xl font-semibold tabular-nums ${c}`}>{value}</div>
      {hint && <div className="mt-1 text-xs text-cloud/50">{hint}</div>}
    </div>
  );
}

const BADGE: Record<string, string> = {
  good: "bg-signal/15 text-signal ring-signal/30", warn: "bg-amber-400/10 text-amber-300 ring-amber-300/30",
  bad: "bg-rose-500/10 text-rose-300 ring-rose-400/30", info: "bg-sky-400/10 text-sky-300 ring-sky-300/30", muted: "bg-cloud/5 text-cloud/60 ring-cloud/15",
};
export function Badge({ children, tone = "muted" }: { children: ReactNode; tone?: keyof typeof BADGE }) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${BADGE[tone]}`}>{children}</span>;
}

const STATUS_TONE: Record<string, keyof typeof BADGE> = {
  delivered: "good", settled: "good", settlement_pending: "good", closed: "good", completed: "good", accepted: "good", PASS: "good", proposed: "good", captured: "good", won: "good",
  failed: "bad", cancelled: "bad", disputed: "bad", FAIL: "bad", denied: "bad", killed: "bad", lost: "bad", rejected: "bad", sev1: "bad", sev2: "bad",
  on_hold: "warn", escalated: "warn", BLOCKED: "warn", open: "warn", draft: "muted", NOT_TESTED: "muted", suppressed: "muted", expired: "muted",
};
export const StatusBadge = ({ s }: { s: string }) => <Badge tone={STATUS_TONE[s] ?? "info"}>{s.replaceAll("_", " ")}</Badge>;

export type DataKind = "recorded" | "simulated" | "estimate" | "assumption";
export function DataLabel({ kind }: { kind: DataKind }) {
  const tone = { recorded: "good", simulated: "warn", estimate: "info", assumption: "muted" }[kind] as keyof typeof BADGE;
  return <Badge tone={tone}>{kind}</Badge>;
}

export function Table({ head, rows, empty = "Nothing here yet.", label }: { head: ReactNode[]; rows: ReactNode[][]; empty?: string; label?: string }) {
  if (!rows.length) return <p className="text-sm text-cloud/50">{empty}</p>;
  // Scrollable region is keyboard-focusable and named, so keyboard users can scroll wide tables (WCAG 2.1.1).
  const name = label ?? head.filter((h) => typeof h === "string").slice(0, 3).join(", ");
  return (
    <div className="overflow-x-auto rounded-md focus-visible:outline-2 focus-visible:outline-signal" tabIndex={0} role="region" aria-label={name ? `Table: ${name}` : "Table"}>
      <table className="w-full text-left text-sm">
        <thead><tr className="text-xs uppercase tracking-wider text-cloud/45">{head.map((h, i) => <th key={i} className="pb-2 pr-4 font-medium">{h}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i} className="border-t border-cloud/[0.07]">{r.map((c, j) => <td key={j} className="py-2 pr-4 align-top">{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

export function Button({ children, variant = "primary", ...p }: { children: ReactNode; variant?: "primary" | "ghost" | "danger" } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  const v = { primary: "bg-signal text-carbon hover:brightness-110", ghost: "border border-cloud/20 text-cloud hover:bg-cloud/10", danger: "border border-rose-400/40 text-rose-300 hover:bg-rose-500/10" }[variant];
  return <button {...p} className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition ${v} ${p.className ?? ""}`}>{children}</button>;
}

export function Flash({ sp }: { sp: Record<string, string | string[] | undefined> }) {
  const ok = typeof sp.ok === "string" ? sp.ok : null, err = typeof sp.error === "string" ? sp.error : null;
  if (!ok && !err) return null;
  return (
    <div role={err ? "alert" : "status"} data-flash={err ? "error" : "ok"} className={`rise mb-4 rounded-xl px-4 py-3 text-sm ${err ? "bg-rose-500/10 text-rose-200 ring-1 ring-rose-400/30" : "bg-signal/10 text-signal ring-1 ring-signal/30"}`}>
      {err ?? ok}
    </div>
  );
}

export function PageHeader({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="font-display text-3xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-1 max-w-2xl text-sm text-cloud/60">{subtitle}</p>}
      </div>
      <div className="flex gap-2">{children}</div>
    </div>
  );
}

export const NavLink = ({ href, children, active }: { href: string; children: ReactNode; active?: boolean }) => (
  <Link href={href} className={`block rounded-lg px-3 py-2 text-sm transition ${active ? "bg-signal/15 text-signal" : "text-cloud/70 hover:bg-cloud/5 hover:text-cloud"}`}>{children}</Link>
);

export const short = (id: string | null | undefined) => (id ? id.slice(0, 8) : "—");
export const when = (d: Date | string | null | undefined) =>
  d ? new Date(d).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";

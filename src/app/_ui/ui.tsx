import Link from "next/link";
import { Children, type ReactNode } from "react";
import { formatUsd } from "@/lib/money";
import { FlashFocus } from "./flash-focus";
import { ShareLink } from "./share";
import { Carousel } from "./carousel";
import { Fold, MoreRows } from "./fold";
import { PERSONAS, type PersonaKey } from "@/lib/personas";

export const usd = (c: number | string | null | undefined) => (c === null || c === undefined ? "—" : formatUsd(Number(c)));

/** A titled card opens and closes. `fold` starts it closed: for what is secondary, never for something that waits on a person. Figures come from records unless the
    card says otherwise (simulated, estimate, assumption). `note` stays visible when closed. */
export function Card({ title, children, actions, label, note, fold = false, className = "" }: { title?: ReactNode; children: ReactNode; actions?: ReactNode; label?: DataKind; note?: ReactNode; fold?: boolean; className?: string }) {
  const body = <>{actions && <div className="mb-3 flex items-center justify-end gap-2">{actions}</div>}{children}</>;
  return (
    <section className={`card glass rise min-w-0 rounded-2xl ${className}`}>
      {title ? <Fold name={typeof title === "string" ? title.replace(/[\d$.,]+/g, "#") : "card"} closed={fold} summary={<>
        <h2 className="font-display min-w-0 text-base font-semibold tracking-tight text-cloud">{title}</h2>
        <span className="ml-auto flex shrink-0 items-center gap-2">{note !== undefined && note !== null && <span className="text-xs text-quiet">{note}</span>}{label && label !== "recorded" && <DataLabel kind={label} />}</span></>}>{body}</Fold>
        : <div className="p-5">{body}</div>}
    </section>
  );
}

/** Key figures: a grid, and on a phone one row to swipe when there are more than four. */
export function Stats({ label, children, cols = "md:grid-cols-4" }: { label: string; children: ReactNode; cols?: string }) {
  const few = Children.count(children) <= 4;
  if (few) return <div className={`grid grid-cols-2 gap-3 ${cols}`}>{children}</div>;
  return <Carousel label={label} item="basis-[46%] md:basis-auto [&>*]:h-full" grid={`md:grid ${cols} md:overflow-visible`}>{children}</Carousel>;
}

export function PersonaBadge({ persona, children }: { persona: PersonaKey; children?: ReactNode }) {
  return <span data-persona={persona} className="inline-flex items-center gap-1.5 rounded-full bg-accent/12 px-2 py-0.5 text-2xs font-semibold text-accent ring-1 ring-accent/30"><span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />{children ?? PERSONAS[persona]}</span>;
}

export function Stat({ label, value, hint, tone = "default" }: { label: string; value: ReactNode; hint?: ReactNode; tone?: "default" | "good" | "warn" | "bad" }) {
  const c = { default: "text-cloud", good: "text-signal", warn: "text-amber-300", bad: "text-rose-400" }[tone];
  return (
    <div className="rounded-xl border border-cloud/10 bg-cloud/[0.03] p-4">
      <div className="text-xs font-medium text-quiet">{label}</div>
      <div className={`font-display mt-1 text-2xl font-semibold tracking-tight ${c}`}>{value}</div>
      {hint && <div className="mt-1 text-xs text-quiet">{hint}</div>}
    </div>
  );
}

const BADGE: Record<string, string> = {
  good: "bg-signal/15 text-signal ring-signal/30", warn: "bg-amber-400/10 text-amber-300 ring-amber-300/30",
  bad: "bg-rose-500/10 text-rose-300 ring-rose-400/30", info: "bg-sky-400/10 text-sky-300 ring-sky-300/30", muted: "bg-cloud/5 text-quiet ring-cloud/15",
};
export function Badge({ children, tone = "muted" }: { children: ReactNode; tone?: keyof typeof BADGE }) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-2xs font-medium ring-1 ${BADGE[tone]}`}>{children}</span>;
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

const LONG = 8;
export function Table({ head, rows, empty = "Nothing here yet.", label }: { head: ReactNode[]; rows: ReactNode[][]; empty?: string; label?: string }) {
  if (!rows.length) return <p className="text-sm text-quiet">{empty}</p>;
  // Scrollable region is keyboard-focusable and named, so keyboard users can scroll wide tables (WCAG 2.1.1).
  const name = label ?? head.filter((h) => typeof h === "string").slice(0, 3).join(", ");
  const lines = rows.map((r, i) => <tr key={i} className="border-t border-cloud/[0.07]">{r.map((c, j) => <td key={j} className="py-2 pr-4 align-top">{c}</td>)}</tr>);
  const cut = lines.length > LONG + 2 ? LONG : lines.length;             // never a button for one or two rows
  return (
    <div className="overflow-x-auto rounded-md focus-visible:outline-2 focus-visible:outline-accent" tabIndex={0} role="region" aria-label={name ? `Table: ${name}` : "Table"}>
      <table className="w-full text-left text-sm">
        <thead><tr className="text-xs text-quiet">{head.map((h, i) => <th key={i} className="pb-2 pr-4 font-medium">{h}</th>)}</tr></thead>
        <tbody>{lines.slice(0, cut)}</tbody>{cut < lines.length && <MoreRows rows={lines.slice(cut)} count={lines.length - cut} />}
      </table>
    </div>
  );
}

export { Button } from "./button";
export { Carousel } from "./carousel";

export function Flash({ sp }: { sp: Record<string, string | string[] | undefined> }) {
  const ok = typeof sp.ok === "string" ? sp.ok : null, err = typeof sp.error === "string" ? sp.error : null;
  if (!ok && !err) return null;
  const link = /\/(?:join\/[0-9a-f]{64}|track\/[0-9a-f]{48})\b/.exec(ok ?? "")?.[0];
  return (
    <FlashFocus error={!!err} className={`rise mb-4 rounded-xl px-4 py-3 text-sm outline-none focus-visible:ring-2 ${err ? "bg-rose-500/10 text-rose-200 ring-1 ring-rose-400/30" : "bg-signal/10 text-signal ring-1 ring-signal/30"}`}>
      <span className="break-words">{err ?? ok}</span>{!err && link && <ShareLink path={link} />}
    </FlashFocus>
  );
}

export function PageHeader({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="font-display text-2xl font-semibold sm:text-3xl tracking-tight">{title}</h1>
        {subtitle && <p className="mt-1 max-w-2xl text-sm text-quiet">{subtitle}</p>}
      </div>
      <div className="flex gap-2">{children}</div>
    </div>
  );
}

export { NavLink } from "./nav-link";

export const short = (id: string | null | undefined) => (id ? id.slice(0, 8) : "—");
export const when = (d: Date | string | null | undefined) =>
  d ? new Date(d).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—";

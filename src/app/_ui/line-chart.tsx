"use client";
import { useEffect, useRef, useState } from "react";
import { ticks } from "@/domains/reporting/insights";

/** "count", "usd" (values are cents) or "pct". A name, not a function: the page that uses the chart runs on the server. */
export type Unit = "count" | "usd" | "pct";
export const show = (v: number | null, unit: Unit) => (v === null ? "No data" : unit === "pct" ? `${v}%` : unit === "usd" ? `${v < 0 ? "-" : ""}$${(Math.abs(v) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : v.toLocaleString("en-US"));
const axis = (v: number, unit: Unit) => (unit === "usd" ? `$${Number((v / 100).toFixed(2)).toLocaleString("en-US")}` : show(v, unit));
/** Blue and orange: the first two places of a palette checked for colour-blind readers on this surface. Grey is for what the line is compared with. */
const COLOR = { one: "#338ced", two: "#e76624", before: "#8f8f8b" };
export interface Series { name: string; color: keyof typeof COLOR; values: (number | null)[] }

/** Lines over time on one scale that starts at zero. A point without data is a gap, never a zero. Arrow keys read it as the pointer does. */
export function LineChart({ title, labels, short, series, unit, target }: { title: string; labels: string[]; short: string[]; series: Series[]; unit: Unit; target?: { name: string; value: number } }) {
  const box = useRef<HTMLDivElement>(null), [w, setW] = useState(640), [at, setAt] = useState<number | null>(null);
  useEffect(() => {
    const o = new ResizeObserver(([e]) => setW(Math.max(240, Math.round(e!.contentRect.width)))); o.observe(box.current!); return () => o.disconnect();
  }, []);
  const H = 220, n = labels.length, all = series.flatMap((s) => s.values).filter((v) => v !== null), empty = !all.length || (unit !== "pct" && all.every((v) => v === 0));
  const scale = unit === "pct" ? [0, 25, 50, 75, 100] : ticks(Math.max(...all, target?.value ?? 0, unit === "usd" ? 100 : 4)), top = scale.at(-1)!;
  const left = 14 + Math.max(...scale.map((t) => axis(t, unit).length)) * 7.5, right = 12, x = (i: number) => left + (n < 2 ? 0 : (i * (w - left - right)) / (n - 1)), y = (v: number) => 12 + (1 - v / top) * (H - 42);
  const path = (v: (number | null)[]) => v.map((p, i) => (p === null ? "" : `${i && v[i - 1] !== null ? "L" : "M"}${x(i).toFixed(1)} ${y(p).toFixed(1)}`)).join("");
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((w - left) / 72))));
  const move = (d: number) => setAt((a) => Math.min(n - 1, Math.max(0, a === null ? n - 1 : a + d)));
  return (
    <figure className="min-w-0">
      {(series.length > 1 || target) && <figcaption className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-soft">{series.map((s) => <span key={s.name} className="inline-flex items-center gap-2"><svg width="16" height="8" aria-hidden><path d="M0 4H16" stroke={COLOR[s.color]} strokeWidth="2" /></svg>{s.name}</span>)}
        {target && <span className="inline-flex items-center gap-2"><svg width="16" height="8" aria-hidden><path d="M0 4H16" stroke="#cfcfca" strokeWidth="1.5" strokeDasharray="5 3" /></svg>{target.name} {show(target.value, unit)}</span>}</figcaption>}
      <div ref={box} className="relative rounded-md outline-none focus-visible:ring-2 focus-visible:ring-signal" tabIndex={0} role="group" aria-label={`${title}. Use the left and right arrow keys to read each point.`}
        onKeyDown={(e) => { const d = { ArrowLeft: -1, ArrowRight: 1, Home: -n, End: n }[e.key]; if (d) { e.preventDefault(); move(d); } else if (e.key === "Escape") setAt(null); }} onBlur={() => setAt(null)}
        onPointerMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); setAt(n < 2 ? 0 : Math.min(n - 1, Math.max(0, Math.round(((e.clientX - r.left - left) / (r.width - left - right)) * (n - 1))))); }} onPointerLeave={() => setAt(null)}>
        <svg width="100%" height={H} viewBox={`0 0 ${w} ${H}`} aria-hidden className="block">
          {scale.map((t) => <g key={t}><path d={`M${left} ${y(t)}H${w - right}`} stroke={t ? "#303030" : "#5a5a57"} /><text x={left - 8} y={y(t) + 4} textAnchor="end" className="fill-quiet text-2xs tabular-nums">{axis(t, unit)}</text></g>)}
          {short.map((l, i) => (n - 1 - i) % every === 0 && <text key={i} x={x(i)} y={H - 8} textAnchor={i === n - 1 && n > 1 ? "end" : i === 0 ? "start" : "middle"} className="fill-quiet text-2xs">{l}</text>)}
          {!empty && target && <path d={`M${left} ${y(target.value)}H${w - right}`} stroke="#cfcfca" strokeWidth="1.5" strokeDasharray="6 4" />}
          {at !== null && <path d={`M${x(at)} 12V${H - 30}`} stroke="#8f8f8b" />}
          {!empty && [...series].reverse().map((s) => <g key={s.name}><path d={path(s.values)} fill="none" stroke={COLOR[s.color]} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
            {s.values.map((v, i) => v !== null && (i === at || (at === null && i === n - 1 && s.color !== "before") || ((i === 0 || s.values[i - 1] === null) && (i === n - 1 || s.values[i + 1] === null))) && <circle key={i} cx={x(i)} cy={y(v)} r="4" fill={COLOR[s.color]} stroke="#191918" strokeWidth="2" />)}</g>)}
          {empty && <text x={(left + w) / 2} y={H / 2 - 8} textAnchor="middle" className="fill-soft text-sm">No data in this period yet</text>}
        </svg>
        {at !== null && <div className={`pointer-events-none absolute top-2 z-10 max-w-60 rounded-lg border border-cloud/15 bg-[#232322] px-3 py-2 text-xs shadow-xl ${x(at) > w / 2 ? "" : "right-3"}`} style={x(at) > w / 2 ? { left: left + 6 } : undefined}>
          <p className="text-quiet">{labels[at]}</p>{series.map((s) => <p key={s.name} className="mt-1 flex items-center gap-2"><svg width="12" height="8" aria-hidden className="flex-none"><path d="M0 4H12" stroke={COLOR[s.color]} strokeWidth="2" /></svg><b className="text-sm text-cloud">{show(s.values[at] ?? null, unit)}</b><span className="text-quiet">{s.name}</span></p>)}</div>}
        <p className="sr-only" aria-live="polite">{at !== null && `${labels[at]}: ${series.map((s) => `${s.name} ${show(s.values[at] ?? null, unit)}`).join(", ")}`}</p>
      </div>
      <details className="mt-2 text-xs"><summary className="inline-block cursor-pointer py-1 text-quiet hover:text-cloud">Show the numbers</summary>
        <div className="mt-1 max-h-64 overflow-auto rounded-md focus-visible:outline-2 focus-visible:outline-signal" tabIndex={0} role="region" aria-label={`Numbers: ${title}`}><table className="w-full text-left"><thead><tr className="text-quiet"><th className="py-1 pr-4 font-medium">When</th>{series.map((s) => <th key={s.name} className="py-1 pr-4 font-medium">{s.name}</th>)}</tr></thead>
          <tbody>{labels.map((l, i) => <tr key={i} className="border-t border-cloud/10"><td className="py-1 pr-4">{l}</td>{series.map((s) => <td key={s.name} className="py-1 pr-4">{show(s.values[i] ?? null, unit)}</td>)}</tr>)}</tbody></table></div></details>
    </figure>
  );
}

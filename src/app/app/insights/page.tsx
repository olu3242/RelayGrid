import Link from "next/link";
import { asUser } from "@/server/auth";
import { margin, marginPct, netPerHour, onTime, PERIODS, perHour, points, total, type Day } from "@/domains/reporting/insights";
import { LineChart } from "../../_ui/line-chart";
import { Card, PageHeader, Table, usd } from "../../_ui/ui";

type Share = { delivered: number; timed: number; on_time: number };
type Data = { from: string; to: string; days: number; daily: Day[]; targets: { on_time_pct: number; deliveries_per_hour: number; margin_pct: number; courier_net_hour_cents: number };
  merchants: (Share & { name: string; sold: number })[]; zips: (Share & { zip: string })[]; hours: { dow: number; hour: number; n: number }[]; open: Record<string, number> };
const date = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], HEAT = ["fill-[#1757ac]", "fill-[#2370cd]", "fill-[#338ced]", "fill-[#84b9f3]", "fill-[#cce3fd]"];
const OPEN: [string, string[], string][] = [["Booked, not packed", ["confirmed"], "/app/orders"], ["Waiting for a courier", ["ready_for_pickup", "planned", "offered"], "/app/ops"], ["With a courier", ["assigned", "arrived_pickup", "picked_up", "in_transit", "arrived_dropoff"], "/app/ops"], ["On hold", ["on_hold"], "/app/ops"]];
const late = (x: Share) => (x.timed ? `${Math.round((1000 * x.on_time) / x.timed) / 10}%` : "No data");

/** One figure and how it moved. The arrow and the words say it, colour only helps. */
function Figure({ label, now, was, text, goal }: { label: string; now: number | null; was: number | null; text: (x: number) => string; goal?: number }) {
  const d = now !== null && was !== null ? now - was : null, up = (d ?? 0) > 0;
  return <div className="rounded-xl border border-cloud/10 bg-cloud/[0.03] p-3 sm:p-4"><p className="text-xs font-medium text-quiet">{label}</p><p className="font-display mt-1 text-2xl font-semibold tracking-tight">{now === null ? "No data" : text(now)}</p>
    <p className="mt-1 text-xs text-quiet">{d === null ? "Nothing before to compare with" : d === 0 ? "Same as the period before" : <><span className={up ? "text-accent" : "text-amber-300"}><span aria-hidden>{up ? "▲" : "▼"}</span> {up ? "Up" : "Down"}</span> from {text(was!)}</>}</p>
    {goal !== undefined && <p className="mt-0.5 text-xs text-quiet">Target {text(goal)}{now !== null && (now >= goal ? ", met" : ", not met")}</p>}</div>;
}
const Bar = ({ part }: { part: number }) => <svg viewBox="0 0 100 8" preserveAspectRatio="none" className="mt-2 hidden h-2 w-full min-w-16 sm:block" aria-hidden><rect width="100" height="8" className="fill-cloud/10" /><rect width={Math.max(part * 100, 1)} height="8" fill="#338ced" /></svg>;

/** The dashboard: a period against the one before it, from the same tables that Power BI reads. */
export default async function Insights({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams, days = PERIODS.find(([d]) => String(d) === sp.days)?.[0] ?? 28;
  const v = await asUser(async (q) => (await q<{ v: Data }>("select public.insights($1) v", [days]))[0]!.v);
  const before = v.daily.slice(0, days), now = v.daily.slice(days), a = total(now), b = total(before), p = points(now), old = points(before), t = v.targets;
  const labels = p.map((x) => (x.from === x.to ? date(x.from) : `${date(x.from)} – ${date(x.to)}`)), most = Math.max(1, ...v.hours.map((h) => h.n)), cell = (dow: number, hour: number) => v.hours.find((h) => h.dow === dow && h.hour === hour)?.n ?? 0;
  const used = v.hours.map((h) => h.hour), first = Math.min(8, ...used), last = Math.max(19, ...used), hours = Array.from({ length: last - first + 1 }, (_, i) => first + i), clock = (h: number) => `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`;
  const busiest = [...v.hours].sort((x, y) => y.n - x.n)[0], topMerchant = v.merchants[0]?.delivered ?? 1, topZip = v.zips[0]?.delivered ?? 1;
  return (
    <>
      <PageHeader title="Insights" subtitle={`${date(v.from)} to ${date(v.to)}, compared with the ${days} days before. Today is not over yet.`}><Link href="/app/insights/power-bi" className="rounded-lg border border-cloud/20 px-3 py-1.5 text-sm font-semibold hover:bg-cloud/10">Power BI</Link></PageHeader>
      <nav aria-label="Period" className="mb-4 flex flex-wrap gap-2">{PERIODS.map(([d, name]) => <Link key={d} href={`/app/insights?days=${d}`} aria-current={d === days ? "true" : undefined} className={`rounded-lg border px-3 py-1.5 text-sm font-semibold ${d === days ? "border-accent/50 bg-accent/10 text-accent" : "border-cloud/15 text-soft hover:bg-cloud/10"}`}>{name}</Link>)}</nav>
      <div className="grid gap-4">
        <Card title="The period in figures" label="recorded"><div className="grid grid-cols-2 gap-3 xl:grid-cols-3">
          <Figure label="Delivered" now={a.delivered} was={b.delivered} text={(x) => x.toLocaleString("en-US")} />
          <Figure label="On time" now={onTime(a)} was={onTime(b)} text={(x) => `${x}%`} goal={t.on_time_pct} />
          <Figure label="Revenue of finished routes" now={a.revenue} was={b.revenue} text={usd} />
          <Figure label="Margin after courier and variable costs" now={marginPct(a)} was={marginPct(b)} text={(x) => `${x}%`} goal={t.margin_pct} />
          <Figure label="Deliveries per courier hour" now={perHour(a)} was={perHour(b)} text={String} goal={t.deliveries_per_hour} />
          <Figure label="Courier net per engaged hour" now={netPerHour(a)} was={netPerHour(b)} text={usd} goal={t.courier_net_hour_cents} /></div>
          <p className="mt-3 text-xs text-quiet">{a.booked} booked and {a.failed} with a failed attempt in this period. Margin: {usd(margin(a))}, without fixed costs. Hours are the planned hours of finished routes; courier net is without tips and after estimated vehicle costs.</p></Card>
        <div className="grid gap-4 xl:grid-cols-2">
          <Card title="Deliveries" label="recorded"><LineChart title="Deliveries" labels={labels} short={p.map((x) => date(x.from))} unit="count" series={[{ name: "This period", color: "one", values: p.map((x) => x.delivered) }, { name: "Period before", color: "before", values: p.map((_, i) => old[i]?.delivered ?? null) }]} /></Card>
          <Card title="On time" label="recorded"><LineChart title="On time" labels={labels} short={p.map((x) => date(x.from))} unit="pct" target={{ name: "Target", value: t.on_time_pct }} series={[{ name: "Delivered on time", color: "one", values: p.map(onTime) }]} /></Card>
          <Card title="Money of finished routes" label="recorded"><LineChart title="Money of finished routes" labels={labels} short={p.map((x) => date(x.from))} unit="usd" series={[{ name: "Revenue", color: "one", values: p.map((x) => x.revenue) }, { name: "Courier pay and variable costs", color: "two", values: p.map((x) => x.pay + x.variable) }]} />
            <p className="mt-2 text-xs text-quiet">The space between the lines is the margin.</p></Card>
          <Card title="When deliveries arrive" label="recorded">
            {busiest ? <><svg viewBox={`0 0 ${40 + hours.length * 24} 200`} className="block w-full max-w-lg" role="img" aria-label={`Deliveries by weekday and hour. Busiest: ${WEEKDAYS[busiest.dow - 1]} ${clock(busiest.hour)} with ${busiest.n}.`}>
              {WEEKDAYS.map((d, r) => <g key={d}><text x="0" y={r * 24 + 16} className="fill-quiet text-[12px]">{d}</text>{hours.map((h, c) => { const n = cell(r + 1, h); return <rect key={h} x={40 + c * 24} y={r * 24} width="22" height="22" rx="4" className={n ? HEAT[Math.min(4, Math.floor((n / most) * 4.999))] : "fill-cloud/[0.05]"}><title>{`${d} ${clock(h)}: ${n}`}</title></rect>; })}</g>)}
              {hours.map((h, c) => c % 3 === 0 && <text key={h} x={40 + c * 24} y="186" className="fill-quiet text-[12px]">{clock(h)}</text>)}</svg>
              <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-quiet">Fewer <svg width="78" height="14" aria-hidden>{HEAT.map((f, i) => <rect key={f} x={i * 16} width="14" height="14" rx="3" className={f} />)}</svg> More (up to {most}). Busiest: {WEEKDAYS[busiest.dow - 1]} {clock(busiest.hour)}.</p>
              <details className="mt-2 text-xs"><summary className="inline-block cursor-pointer py-1 text-quiet hover:text-cloud">Show the numbers</summary><Table label="Deliveries by weekday and hour" head={["", ...hours.map(clock)]} rows={WEEKDAYS.map((d, r) => [d, ...hours.map((h) => cell(r + 1, h))])} /></details></>
              : <p className="text-sm text-quiet">No deliveries in this period yet.</p>}</Card>
        </div>
        <Card title="Orders open now" label="recorded"><ul className="grid grid-cols-2 gap-3 xl:grid-cols-4">{OPEN.map(([name, states, href]) => <li key={name}><Link href={href} className="block rounded-xl border border-cloud/10 p-4 hover:bg-cloud/5"><span className="block text-xs font-medium text-quiet">{name}</span><span className="font-display text-2xl font-semibold">{states.reduce((s, x) => s + (v.open[x] ?? 0), 0)}</span></Link></li>)}</ul></Card>
        <div className="grid gap-4 xl:grid-cols-2">
          <Card title="Merchants" label="recorded"><Table label="Merchants" empty="No deliveries in this period yet." head={["Merchant", "Delivered", "", "On time", "Prices"]} rows={v.merchants.slice(0, 15).map((m) => [m.name, m.delivered, <Bar key="b" part={m.delivered / topMerchant} />, late(m), usd(m.sold)])} />
            {v.merchants.length > 15 && <p className="mt-2 text-xs text-quiet">The 15 largest of {v.merchants.length}.</p>}</Card>
          <Card title="Where deliveries go" label="recorded"><Table label="ZIP codes" empty="No deliveries in this period yet." head={["ZIP code", "Delivered", "", "On time"]} rows={v.zips.slice(0, 15).map((z) => [z.zip, z.delivered, <Bar key="b" part={z.delivered / topZip} />, late(z)])} />
            {v.zips.length > 15 && <p className="mt-2 text-xs text-quiet">The 15 busiest of {v.zips.length}.</p>}</Card>
        </div>
      </div>
    </>
  );
}

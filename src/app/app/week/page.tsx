import { asUser } from "@/server/auth";
import { Badge, Button, Card, Flash, PageHeader, Stat, Table, usd } from "../../_ui/ui";
import { takeSuggestion } from "./actions";

type N = { delivered: number; with_time: number; on_time_pct: number | null; failed: number; routes: number; deliveries_per_hour: number | null; revenue_cents: number; margin_cents: number; margin_pct: number | null; courier_net_hour_cents: number | null; merchants: number; top_merchant_pct: number | null };
type Report = { week_start: string; final: boolean; numbers: N; before: N; risks: Record<string, number>; targets: { on_time_pct: number; deliveries_per_hour: number; margin_pct: number; courier_net_hour_cents: number } };
const RISKS: Record<string, [string, string]> = { critical_alerts: ["Critical alerts", "/app/health"], overdue_problems: ["Problems past their deadline", "/app/ops"], late_now: ["Deliveries past their time", "/app/ops"], money_differences: ["Open money differences", "/app/finance"], papers_expiring_30d: ["Couriers whose papers run out in 30 days", "/app/hq"], go_live_items_open: ["Go-live items not passed", "/app/readiness"] };

type Real = { days: number; needed: number; pickup: { wait_minutes: number | null; pickups: number }; measures: { key: string; now: number; real: number | null; n: number; suggest: number | null }[] };
const MEASURE: Record<string, [string, string, string]> = { avg_speed_mph: ["Driving speed", "mph", "changes prices and courier pay"], service_minutes_per_stop: ["Time at the door", "min", "changes prices and courier pay"],
  risk_minutes: ["Safety time before a promise", "min", "changes when an order counts as at risk"] };

/** B124: one week against the targets. A number without data says so; nothing is rounded up to look better. */
export default async function Week({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams, ask = typeof sp.week === "string" && /^\d{4}-\d{2}-\d{2}$/.test(sp.week) ? sp.week : null;
  const { r, weeks, real, owner } = await asUser(async (q) => ({
    r: (await q<{ r: Report }>("select public.week_report(coalesce($1::date, (now() at time zone 'America/Chicago')::date - 7)) r", [ask]))[0]!.r,
    real: (await q<{ r: Real }>("select public.plan_and_reality() r"))[0]!.r,
    owner: (await q<{ o: boolean }>("select exists (select 1 from public.organization_memberships m join public.organizations g on g.id = m.organization_id where m.user_id = (select auth.uid()) and g.kind = 'platform' and m.role = 'owner' and m.status = 'active') o"))[0]!.o,
    weeks: await q<{ d: string; l: string }>("select x::date::text d, to_char(x, 'Mon FMDD') l from generate_series(date_trunc('week', now() at time zone 'America/Chicago') - interval '5 weeks', date_trunc('week', now() at time zone 'America/Chicago'), interval '1 week') x order by x desc"),
  }));
  const n = r.numbers, b = r.before, t = r.targets;
  const row = (label: string, v: number | null, was: number | null, goal: number, show: (x: number) => string) => {
    const diff = v !== null && was !== null ? v - was : null;
    return <Stat key={label} label={label} value={v === null ? "No data" : show(v)} tone={v === null ? "default" : v >= goal ? "good" : "warn"}
      hint={<>Target {show(goal)}. {was === null ? "No data the week before." : diff === 0 ? "Same as the week before." : `${show(was)} the week before.`}</>} />;
  };
  return (
    <>
      <PageHeader title="Weekly report" subtitle={`Week of ${new Date(`${r.week_start}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })}. ${r.final ? "Kept as it was on Monday morning." : "Not closed yet: the numbers can still change."}`} />
      <Flash sp={sp} />
      <nav aria-label="Week" className="mb-4 flex flex-wrap gap-2">{weeks.map((x, i) => <a key={x.d} href={`/app/week?week=${x.d}`} aria-current={x.d === r.week_start ? "date" : undefined} className={`rounded-lg border px-3 py-1.5 text-sm font-semibold ${x.d === r.week_start ? "border-signal/50 bg-signal/10 text-signal" : "border-cloud/15 text-cloud/75 hover:bg-cloud/10"}`}>{i ? x.l : "This week"}</a>)}</nav>
      <div className="grid gap-4">
        <Card title="Against the targets" label="recorded"><div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {row("On time", n.on_time_pct, b.on_time_pct, t.on_time_pct, (x) => `${x}%`)}{row("Deliveries per courier hour", n.deliveries_per_hour, b.deliveries_per_hour, t.deliveries_per_hour, String)}
          {row("Margin after courier and variable costs", n.margin_pct, b.margin_pct, t.margin_pct, (x) => `${x}%`)}{row("Courier net per engaged hour", n.courier_net_hour_cents, b.courier_net_hour_cents, t.courier_net_hour_cents, (x) => usd(x))}</div>
          <p className="mt-3 text-xs text-cloud/60">Hours are the planned hours of each accepted route, with the way to the first pickup and expected waiting. Courier net is pay less estimated vehicle costs, without tips. Fixed costs are not in the margin.</p></Card>
        <div className="grid gap-4 xl:grid-cols-2">
          <Card title="Volume" label="recorded"><dl className="grid grid-cols-2 gap-3 text-sm">{([["Delivered", n.delivered, b.delivered], ["Failed attempts", n.failed, b.failed], ["Routes finished", n.routes, b.routes], ["Merchants served", n.merchants, b.merchants], ["Revenue of finished routes", usd(n.revenue_cents), usd(b.revenue_cents)], ["Share of the largest merchant", n.top_merchant_pct === null ? "No data" : `${n.top_merchant_pct}%`, b.top_merchant_pct === null ? "no data" : `${b.top_merchant_pct}%`]] as const).map(([k, v, was]) =>
            <div key={k}><dt className="text-cloud/60">{k}</dt><dd className="text-lg font-semibold">{v} <span className="text-xs font-normal text-cloud/55">before: {was}</span></dd></div>)}</dl></Card>
          <Card title={r.final ? "Open risks on Monday morning" : "Open risks now"} label="recorded"><ul className="divide-y divide-cloud/10 text-sm">{Object.entries(RISKS).map(([k, [name, href]]) => <li key={k} className="flex items-center justify-between py-2"><a className="text-signal underline-offset-4 hover:underline" href={href}>{name}</a><Badge tone={r.risks[k] ? "warn" : "good"}>{r.risks[k] ?? 0}</Badge></li>)}</ul></Card>
        </div>
        <Card title={`Plan and real days, last ${real.days} days`} label="recorded">
          <Table label="Plan and real days" head={["", "We plan with", "Real", "Measured", "Suggestion"]} rows={real.measures.map((m) => { const [name, unit, effect] = MEASURE[m.key]!; return [<span key="n">{name}<div className="text-xs text-cloud/60">{effect}</div></span>, `${m.now} ${unit}`, m.real === null ? "No data" : `${m.real} ${unit}`, `${m.n} stops`,
            m.suggest === null ? <span key="s" className="text-cloud/70">{m.n < real.needed ? `Needs ${real.needed} stops` : "Fits"}</span> : owner ? <form key="s" action={takeSuggestion} className="flex min-w-64 flex-wrap items-end gap-2"><input type="hidden" name="key" value={m.key} /><input type="hidden" name="value" value={m.suggest} />
              <label className="min-w-32! flex-1">Why<input name="reason" required minLength={5} aria-label={`Reason for ${name}`} /></label><Button variant="ghost">Use {m.suggest} {unit}</Button></form> : `${m.suggest} ${unit}`]; })} />
          <p className="mt-3 text-xs text-cloud/60">Typical wait at a pickup: {real.pickup.wait_minutes === null ? "no data" : `${real.pickup.wait_minutes} minutes`} ({real.pickup.pickups} pickups). Nothing changes by itself: speed and time at the door make a draft price list, which the owner compares and puts in force in Settings.</p></Card>
      </div>
    </>
  );
}

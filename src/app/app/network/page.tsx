import { asUser } from "@/server/auth";
import { coverageGaps, expansionRecommendation, forecastDemand } from "@/domains/network/intelligence";
import { Badge, Card, PageHeader, Table } from "../../_ui/ui";

export default async function Network() {
  const d = await asUser(async (q) => ({
    history: await q<{ date: string; zone: string; orders: number }>(`select (created_at at time zone 'America/Chicago')::date::text date, dropoff_postal_code zone, count(*)::int orders
      from public.delivery_orders where created_at > now() - interval '56 days' and status not in ('draft','quoted','cancelled') and dropoff_postal_code is not null group by 1, 2 order by 1`),
    coverage: await q<{ territory_name: string; postal_codes: string[] }>("select * from public.list_service_coverage()"),
    zones: await q<{ zone: string; merchants: number; deliveries: number; demand_minutes: number }>(`select dropoff_postal_code zone, count(distinct organization_id)::int merchants,
      count(*) filter (where status in ('delivered','settlement_pending','settled','closed'))::int deliveries, (count(*) * 35)::int demand_minutes
      from public.delivery_orders where created_at > now() - interval '7 days' and dropoff_postal_code is not null group by 1 order by 2 desc`),
    capacityMinutes: Number((await q<{ m: string | null }>("select sum(extract(epoch from (upper(during) - lower(during))) / 60) m from public.courier_availability where upper(during) > now() - interval '7 days'"))[0]?.m ?? 0),
    contribution: Number((await q<{ c: string | null }>("select avg(m.contribution_cents) c from public.route_margins() m join public.routes r on r.id = m.route_id where r.status = 'completed'"))[0]?.c ?? 0),
  }));
  const forecast = forecastDemand(d.history, 7);
  const totalDemand = d.zones.reduce((s, z) => s + z.demand_minutes, 0) || 1;
  const gaps = coverageGaps(d.zones.map((z) => ({ zone: z.zone, merchants: z.merchants, deliveries: z.deliveries, contributionCents: 0, onTimeRate: 0,
    demandCourierHours: z.demand_minutes / 60, availableCourierHours: (d.capacityMinutes * (z.demand_minutes / totalDemand)) / 60 })));
  const exp = expansionRecommendation({ committedRecurringDailyOrders: 0, deliveryDensityPerSqMi: 0, avgRouteContributionCents: d.contribution, qualifiedCourierHours: d.capacityMinutes / 60,
    requiredCourierHours: totalDemand / 60, onTimeRate: 0, workingCapitalCents: 0, requiredWorkingCapitalCents: 1, opsReadinessPass: false });
  return (
    <>
      <PageHeader title="Network intelligence" subtitle="Forecasts are statistical estimates from recorded orders — never merchant commitments. Territory licensing and sales are disabled (D-003).">
        <Badge tone="info">estimate</Badge>
      </PageHeader>
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Service coverage" label="recorded">
          <Table head={["Territory", "ZIPs"]} rows={d.coverage.map((c) => [c.territory_name, <span key="z" className="text-xs text-quiet">{c.postal_codes.join(", ")}</span>])} />
        </Card>
        <Card title={`7-day demand forecast (confidence ${forecast.confidence})`} className="xl:col-span-2" label="estimate">
          {forecast.zones.length === 0 ? <p className="text-sm text-quiet">No order history yet — forecasting needs recorded orders.</p> :
            <Table head={["Zone", "Obs.", ...forecast.zones[0]!.forecast.map((f) => f.date.slice(5))]} rows={forecast.zones.map((z) => [z.zone, z.observations, ...z.forecast.map((f) => f.orders)])} />}
        </Card>
        <Card title="Capacity balance (last 7 days)" className="xl:col-span-2" label="estimate">
          <Table head={["Zone", "Merchants", "Delivered", "Capacity ratio", "Status"]} empty="No recent orders." rows={d.zones.map((z, i) => [z.zone, z.merchants, z.deliveries, gaps[i]!.capacityRatio ?? "—", <Badge key="s" tone={gaps[i]!.status === "shortage" ? "bad" : gaps[i]!.status === "balanced" ? "good" : "info"}>{gaps[i]!.status}</Badge>])} />
          <p className="mt-2 text-xs text-quiet">Assumption: 35 courier-minutes per order; available courier minutes are allocated to zones in proportion to demand.</p>
        </Card>
        <Card title="Expansion gates" fold note={exp.recommend ? "expand" : "not yet"} label="recorded">
          <ul className="space-y-1 text-sm">{exp.gates.map((g) => <li key={g.gate} className="flex justify-between gap-2"><span className="text-soft">{g.gate}</span><Badge tone={g.pass ? "good" : "muted"}>{g.pass ? "pass" : "not met"}</Badge></li>)}</ul>
          <p className="mt-3 text-xs text-quiet">Recommendation: <b>{exp.recommend ? "expand" : "do not expand"}</b>. Inputs without recorded evidence (committed volume, density, on-time, working capital) are treated as not met. Territory commercialization: {exp.territoryCommercialization}.</p>
        </Card>
      </div>
    </>
  );
}

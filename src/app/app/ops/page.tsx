import { asUser } from "@/server/auth";
import { Button, Card, Flash, PageHeader, StatusBadge, Table, usd, short, when, Stat } from "../../_ui/ui";
import { dispatch, disposeFailed, exceptionAction, housekeeping, planRoutes } from "./actions";

type Rec = { action: string; requiresHuman: boolean };

export default async function Ops({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => ({
    territories: await q<{ id: string; name: string; ready: number }>(
      "select t.id::text, t.name, (select count(*)::int from public.delivery_orders o where o.territory_id = t.id and o.status = 'ready_for_pickup' and o.route_id is null) ready from public.territories t where t.status in ('pilot','active') order by name"),
    routes: await q<{ id: string; status: string; planned_start: Date; total_miles: string; revenue_cents: number; target_courier_pay_cents: number; courier_pay_cents: number | null; orders: number; open_offers: number }>(
      `select r.id::text, r.status, r.planned_start, r.total_miles, r.revenue_cents, r.target_courier_pay_cents, r.courier_pay_cents,
              (select count(distinct order_id)::int from public.route_stops s where s.route_id = r.id) orders,
              (select count(*)::int from public.route_offers o where o.route_id = r.id and o.status = 'open') open_offers
         from public.routes r where r.status <> 'cancelled' and r.planned_start > now() - interval '2 days' order by r.planned_start desc limit 30`),
    failed: await q<{ id: string; merchant_reference: string | null; status: string; updated_at: Date }>(
      "select id::text, merchant_reference, status, updated_at from public.delivery_orders where status in ('failed','return_required') order by updated_at limit 30"),
    exceptions: await q<{ id: string; kind: string; severity: string; status: string; order_id: string | null; due_at: Date; description: string; recommended_actions: Rec[] | null }>(
      "select id::text, kind, severity, status, order_id::text, due_at, description, recommended_actions from public.exceptions where status in ('open','acknowledged') order by due_at limit 30"),
  }));
  const hidden = (n: string, v: string) => <input type="hidden" name={n} value={v} />;
  return (
    <>
      <PageHeader title="Operations" subtitle="Plan routes under hard constraints, offer them to eligible couriers at floor-safe pay, and work exceptions to resolution." />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Plan" label="recorded">
          {d.territories.map((t) => (
            <form key={t.id} action={planRoutes} className="mb-3 grid gap-2">
              {hidden("territory", t.id)}
              <Stat label={t.name} value={t.ready} hint="ready orders awaiting a route" />
              <label>Route start in (minutes)<input name="start_in" type="number" defaultValue={60} min={15} max={1440} /></label>
              <Button disabled={!t.ready}>Plan routes</Button>
            </form>
          ))}
          <div className="mt-4 flex flex-wrap gap-2 border-t border-cloud/10 pt-4">
            {[["worker", "Process event queue"], ["expire", "Expire stale offers"], ["late", "Detect late deliveries"], ["recurring", "Generate today's recurring"]].map(([w, l]) => (
              <form key={w} action={housekeeping}>{hidden("what", w!)}<Button variant="ghost">{l}</Button></form>
            ))}
          </div>
        </Card>
        <Card title="Routes" className="xl:col-span-2" label="recorded">
          <Table head={["Route", "Status", "Start", "Orders", "Miles", "Revenue", "Courier pay", ""]} empty="No routes planned." rows={d.routes.map((r) => [
            short(r.id), <StatusBadge key="s" s={r.status} />, when(r.planned_start), r.orders, Number(r.total_miles).toFixed(1), usd(r.revenue_cents),
            r.courier_pay_cents ? usd(r.courier_pay_cents) : <span key="t" className="text-cloud/50">target {usd(r.target_courier_pay_cents)}</span>,
            ["planned", "offered"].includes(r.status) ? <form key="d" action={dispatch}>{hidden("route", r.id)}<Button variant="ghost">{r.open_offers ? `Re-offer (${r.open_offers} open)` : "Offer"}</Button></form> : null,
          ])} />
        </Card>
        {d.failed.length > 0 && <Card title="Failed deliveries" className="xl:col-span-3" label="recorded">
          <Table head={["Order", "Status", "Since", "Disposition"]} rows={d.failed.map((o) => [o.merchant_reference ?? short(o.id), <StatusBadge key="s" s={o.status} />, when(o.updated_at),
            o.status === "failed" ? <div key="d" className="flex gap-1">
              <form action={disposeFailed}>{hidden("order", o.id)}{hidden("to", "return_required")}<input name="reason" placeholder="reason" required /><Button variant="ghost">Return to merchant</Button></form>
            </div> : <span key="w" className="text-xs text-cloud/50">awaiting courier hand-off</span>])} />
        </Card>}
        <Card title="Exceptions" className="xl:col-span-3" label="recorded">
          <Table head={["Kind", "Sev", "Status", "Order", "Due", "Description", "Recommended (human approves)", "Actions"]} empty="No open exceptions." rows={d.exceptions.map((x) => [
            x.kind.replaceAll("_", " "), <StatusBadge key="sv" s={x.severity} />, <StatusBadge key="st" s={x.status} />, short(x.order_id), when(x.due_at),
            <span key="de" className="text-cloud/70">{x.description}</span>,
            <ul key="rec" className="text-xs text-cloud/70">{(x.recommended_actions ?? []).map((a, i) => <li key={i}>• {a.action}{a.requiresHuman ? " (human)" : ""}</li>)}</ul>,
            <div key="a" className="flex min-w-64 flex-col gap-1">
              <div className="flex gap-1">
                {x.status === "open" && <form action={exceptionAction}>{hidden("id", x.id)}{hidden("op", "ack")}<Button variant="ghost">Acknowledge</Button></form>}
                <form action={exceptionAction}>{hidden("id", x.id)}{hidden("op", "recommend")}<Button variant="ghost">Recommend</Button></form>
              </div>
              <form action={exceptionAction} className="flex gap-1">{hidden("id", x.id)}{hidden("op", "attempt")}
                <input name="action" placeholder="recovery step" required /><select name="succeeded" className="w-24!"><option value="no">failed</option><option value="yes">worked</option></select><Button variant="ghost">Log</Button></form>
              <form action={exceptionAction} className="flex gap-1">{hidden("id", x.id)}{hidden("op", "resolve")}
                <input name="root_cause" placeholder="root cause" required /><input name="resolution" placeholder="resolution" required /><Button>Resolve</Button></form>
            </div>,
          ])} />
        </Card>
      </div>
    </>
  );
}

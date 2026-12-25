import Link from "next/link";
import { asUser } from "@/server/auth";
import { Card, PageHeader, Stat, Table, StatusBadge, usd, short, when, DataLabel } from "../../_ui/ui";

type CC = {
  day: string; data_label: string;
  orders: Record<string, number>; dispatch: Record<string, number>;
  exceptions: { open_by_severity: Record<string, number>; breaching_sla: number };
  finance_today_cents: Record<string, number>; finance_mtd_cents: Record<string, number>;
  targets: { monthly_income_target_cents: number; min_cash_reserve_cents: number };
  couriers: Record<string, number>; pipeline: Record<string, number>; agents: Record<string, number>; readiness: Record<string, number>;
  methodology: Record<string, string>;
};

export default async function HQ() {
  const { cc, escalations, breaching } = await asUser(async (q) => ({
    cc: (await q<{ cc: CC }>("select public.command_center() cc"))[0]!.cc,
    escalations: await q<{ id: string; agent_code: string; action: string; confidence: string; created_at: Date }>(
      "select r.id::text, agent_code, action, confidence, created_at from public.agent_runs r where status = 'escalated' and not exists (select 1 from public.agent_run_reviews v where v.run_id = r.id) order by created_at desc limit 5"),
    breaching: await q<{ id: string; kind: string; severity: string; order_id: string; due_at: Date }>(
      "select id::text, kind, severity, order_id::text, due_at from public.exceptions where status in ('open','acknowledged') order by due_at limit 6"),
  }));
  const mtd = cc.finance_mtd_cents, today = cc.finance_today_cents;
  const contributionToday = today.revenue! - today.courier_comp! - today.processing_and_insurance!;
  const contributionMtd = mtd.revenue! - mtd.courier_comp! - mtd.processing_and_insurance!;
  const opProfit = contributionMtd - mtd.fixed_costs_monthly!;
  const actionCount = cc.exceptions.breaching_sla + cc.dispatch.routes_unassigned! + cc.dispatch.offers_expiring_30m! + cc.agents.escalations_pending! + cc.orders.held_for_economics!;
  const label = cc.data_label === "simulated_ledger" ? "simulated" : "recorded";
  return (
    <>
      <PageHeader title="Good morning." subtitle={`Founder command center for ${cc.day} (America/Chicago). Every figure is computed live from database records; nothing is a placeholder.`}>
        <DataLabel kind={label} />
      </PageHeader>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="1 · Needs you now" className="lg:col-span-2" label="recorded">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <Stat label="SLA breaches" value={cc.exceptions.breaching_sla} tone={cc.exceptions.breaching_sla ? "bad" : "good"} />
            <Stat label="Unassigned routes" value={cc.dispatch.routes_unassigned} tone={cc.dispatch.routes_unassigned ? "warn" : "good"} />
            <Stat label="Offers expiring" value={cc.dispatch.offers_expiring_30m} hint="next 30 min" />
            <Stat label="Agent escalations" value={cc.agents.escalations_pending} tone={cc.agents.escalations_pending ? "warn" : "good"} />
            <Stat label="Held (economics)" value={cc.orders.held_for_economics} />
          </div>
          <p className="mt-3 text-xs text-cloud/50">{actionCount === 0 ? "Nothing waiting on you." : `${actionCount} item(s) waiting.`} <Link className="text-signal" href="/app/ops">Open operations →</Link></p>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <Table head={["Exception", "Sev", "Order", "Due"]} empty="No open exceptions." rows={breaching.map((x) => [x.kind.replaceAll("_", " "), <StatusBadge key="s" s={x.severity} />, short(x.order_id), when(x.due_at)])} />
            <Table head={["Agent", "Proposal", "Conf."]} empty="No escalations." rows={escalations.map((e) => [e.agent_code, e.action, Number(e.confidence).toFixed(2)])} />
          </div>
        </Card>
        <Card title="Couriers & capacity" label="recorded">
          <div className="grid grid-cols-2 gap-3">
            <Stat label="Eligible couriers" value={cc.couriers.eligible} />
            <Stat label="Available today" value={cc.couriers.available_today} tone={cc.couriers.available_today ? "good" : "warn"} />
            <Stat label="Awaiting planning" value={cc.orders.awaiting_planning} />
            <Stat label="In flight" value={cc.orders.in_flight} />
          </div>
        </Card>
        <Card title="2 · Today" label={label}>
          <div className="grid grid-cols-2 gap-3">
            <Stat label="Orders submitted" value={cc.orders.created_today} />
            <Stat label="Delivered" value={cc.orders.delivered_today} tone="good" />
            <Stat label="Revenue" value={usd(today.revenue)} />
            <Stat label="Contribution" value={usd(contributionToday)} tone={contributionToday >= 0 ? "good" : "bad"} hint="after courier pay & variable costs" />
          </div>
        </Card>
        <Card title="3 · Month to date vs targets" label={label} className="lg:col-span-2">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Stat label="Revenue" value={usd(mtd.revenue)} />
            <Stat label="Courier compensation" value={usd(mtd.courier_comp)} hint="excludes tips" />
            <Stat label="Fixed costs (month)" value={usd(mtd.fixed_costs_monthly)} />
            <Stat label="Operating profit" value={usd(opProfit)} tone={opProfit >= 0 ? "good" : "bad"} hint={`target owner income ${usd(cc.targets.monthly_income_target_cents)}/mo`} />
          </div>
          <p className="mt-3 text-xs text-cloud/50">Courier payable outstanding: {usd(mtd.courier_payable_outstanding)} · cash reserve floor {usd(cc.targets.min_cash_reserve_cents)}.
            Founder driving earnings are part of courier compensation and are not double-counted. <Link href="/app/simulator" className="text-signal">Model scenarios →</Link></p>
        </Card>
        <Card title="4 · Pipeline" label="recorded">
          <Table head={["Stage", "Prospects"]} empty="No prospects yet." rows={Object.entries(cc.pipeline).map(([k, v]) => [<StatusBadge key={k} s={k} />, v])} />
        </Card>
        <Card title="5 · Pilot readiness" label="recorded">
          <Table head={["Status", "Items"]} rows={Object.entries(cc.readiness).map(([k, v]) => [<StatusBadge key={k} s={k} />, v])} />
          <Link href="/app/readiness" className="mt-3 inline-block text-xs text-signal">Open register →</Link>
        </Card>
        <Card title="Methodology" className="lg:col-span-2">
          <dl className="grid gap-2 text-xs text-cloud/60 md:grid-cols-2">{Object.entries(cc.methodology).map(([k, v]) => <div key={k}><dt className="font-semibold text-cloud/80">{k}</dt><dd>{v}</dd></div>)}</dl>
        </Card>
      </div>
    </>
  );
}

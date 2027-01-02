import { asUser } from "@/server/auth";
import { loadPolicies } from "@/server/services/operations";
import { DEFAULT_SCENARIO, assessTargets, breakEven, simulate, sweep, type ScenarioConfig } from "@/domains/simulation/sim";
import { Badge, Button, Card, Flash, PageHeader, Stat, Stats, Table, usd } from "../../_ui/ui";
import { saveRun } from "./actions";
import { BreakEvenMap } from "./break-even";

type SP = Record<string, string | string[] | undefined>;
const FIELDS: { k: keyof ScenarioConfig; label: string; step?: string }[] = [
  { k: "dailyDeliveries", label: "Deliveries / day" }, { k: "merchants", label: "Active merchants" }, { k: "operatingDaysPerMonth", label: "Operating days / month" },
  { k: "scheduledShare", label: "Scheduled share (0–1)", step: "0.05" }, { k: "scheduledRouteDensity", label: "Orders per scheduled route", step: "0.5" },
  { k: "onDemandRouteDensity", label: "Orders per on-demand route", step: "0.1" }, { k: "avgLoadedMilesPerOrder", label: "Avg loaded miles / order", step: "0.5" },
  { k: "repositioningMilesPerRoute", label: "Repositioning miles / route", step: "0.5" }, { k: "founderHoursPerDay", label: "Founder driving hours / day", step: "0.5" },
  { k: "courierAcceptanceRate", label: "Courier acceptance (0–1)", step: "0.05" }, { k: "fuelCostMultiplier", label: "Fuel cost multiplier", step: "0.05" },
  { k: "failureRate", label: "Failure rate (0–1)", step: "0.005" }, { k: "seed", label: "Random seed" },
];

function scenarioFrom(sp: SP, fixedOverheadMonthlyCents: number): ScenarioConfig {
  const cfg: ScenarioConfig = { ...DEFAULT_SCENARIO, fixedOverheadMonthlyCents };
  for (const f of FIELDS) {
    const v = sp[f.k as string];
    if (typeof v === "string" && v !== "" && Number.isFinite(Number(v))) (cfg as unknown as Record<string, number>)[f.k] = Number(v);
  }
  if (sp.mode === "founder_only") cfg.mode = "founder_only";
  cfg.dailyDeliveries = Math.min(Math.max(cfg.dailyDeliveries, 0), 500);
  cfg.operatingDaysPerMonth = Math.min(Math.max(Math.round(cfg.operatingDaysPerMonth), 1), 31);
  return cfg;
}

export default async function Simulator({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const { policies, fixed, target, runs } = await asUser(async (q) => ({
    policies: await loadPolicies(q),
    fixed: Number((await q<{ s: string | null }>("select sum(monthly_cents) s from public.fixed_costs where active"))[0]?.s ?? 0),
    target: Number((await q<{ t: number }>("select monthly_income_target_cents t from public.founder_targets"))[0]?.t ?? DEFAULT_SCENARIO.founderIncomeTargetMonthlyCents),
    runs: await q<{ id: string; name: string; created_at: Date; summary: Record<string, number> }>("select id::text, name, created_at, summary from public.simulation_runs order by created_at desc limit 5"),
  }));
  const cfg = { ...scenarioFrom(sp, fixed), founderIncomeTargetMonthlyCents: target, pricing: policies.pricing, compensation: policies.compensation };
  const r = simulate(cfg);
  const kpi = assessTargets(r);
  const be = breakEven(cfg);
  const grid = sweep(cfg, [3, 5, 10], [10, 25, 45, 60, 100]);
  return (
    <>
      <PageHeader title="Pilot simulator" subtitle={`Deterministic digital twin of the San Antonio pilot using the ACTIVE policies (${policies.pricing.version}, ${policies.compensation.version}) and your recorded fixed costs. Outputs are simulations, not operating results.`}>
        <Badge tone="warn">simulated</Badge>
      </PageHeader>
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Scenario (assumptions)" label="assumption">
          <form method="get" className="grid grid-cols-2 gap-2">
            {FIELDS.map((f) => <label key={f.k}>{f.label}<input name={f.k} type="number" step={f.step ?? "1"} defaultValue={String(cfg[f.k] ?? "")} /></label>)}
            <label>Mode<select name="mode" defaultValue={cfg.mode}><option value="mixed">mixed</option><option value="founder_only">founder only</option></select></label>
            <div className="col-span-2 flex gap-2"><Button type="submit">Run</Button></div>
          </form>
          <form action={saveRun} className="mt-3 flex gap-2">
            <input type="hidden" name="config" value={JSON.stringify({ ...cfg, pricing: undefined, compensation: undefined, pricing_version: policies.pricing.version, compensation_version: policies.compensation.version })} />
            <input type="hidden" name="summary" value={JSON.stringify({ ...r.monthly, courierNetHourlyCents: r.courier.netHourlyCents, breakEvenDaily: be.breakEvenDailyDeliveries })} />
            <input name="name" placeholder="name this scenario" required /><Button variant="ghost">Save</Button>
          </form>
        </Card>
        <Card title="Monthly result" className="xl:col-span-2" label="simulated">
          <Stats label="Key figures" cols="md:grid-cols-4">
            <Stat label="Revenue" value={usd(r.monthly.revenueCents)} />
            <Stat label="Courier compensation" value={usd(r.monthly.courierCompCents)} hint={`incl. founder driving ${usd(r.monthly.founderDrivingCents)}`} />
            <Stat label="Route contribution" value={usd(r.monthly.routeContributionCents)} tone={r.monthly.routeContributionCents >= 0 ? "good" : "bad"} />
            <Stat label="Operating profit" value={usd(r.monthly.operatingProfitCents)} tone={r.monthly.operatingProfitCents >= 0 ? "good" : "bad"} hint={`after ${usd(r.monthly.fixedOverheadCents)} fixed`} />
            <Stat label="Founder total income" value={usd(r.monthly.founderTotalIncomeCents)} tone={r.monthly.founderTotalIncomeCents >= target ? "good" : "warn"} hint={`target ${usd(target)}`} />
            <Stat label="Courier est. net / h" value={usd(r.courier.netHourlyCents)} tone={r.courier.netHourlyCents >= 2000 ? "good" : "bad"} hint="after vehicle cost, before tips" />
            <Stat label="Break-even volume" value={be.breakEvenDailyDeliveries === null ? "not reached" : `${be.breakEvenDailyDeliveries}/day`} />
            <Stat label="Income-target volume" value={be.incomeTargetDailyDeliveries === null ? "not reached" : `${be.incomeTargetDailyDeliveries}/day`} hint={be.requiredMerchantsForIncome ? `≈ ${be.requiredMerchantsForIncome} merchants at ${be.ordersPerMerchantAssumed}/day each` : undefined} />
          </Stats>
          <div className="mt-4 grid gap-3 md:grid-cols-3">
            <Stat label="Deliveries / courier hour" value={r.courier.deliveriesPerHour} />
            <Stat label="Deadhead share" value={`${Math.round(r.courier.deadheadRatio * 100)}%`} tone={r.courier.deadheadRatio <= 0.2 ? "good" : "warn"} />
            <Stat label="Unfulfilled (capacity)" value={`${Math.round(r.capacity.unfulfilledShare * 100)}%`} tone={r.capacity.shortage ? "warn" : "good"} />
          </div>
        </Card>
        <Card title="KPI targets" label="simulated">
          <Table head={["KPI", "Value", "Target", ""]} rows={kpi.rows.map((k) => [k.label, k.value, `${"min" in k ? k.min : ""}${"min" in k && "max" in k ? "–" : ""}${"max" in k ? k.max : ""}`, <Badge key="m" tone={k.met ? "good" : "bad"}>{k.met ? "met" : "unmet"}</Badge>])} />
          <p className="mt-2 text-xs text-quiet">On-time is an assumption-driven estimate until real delivery data exists.</p>
        </Card>
        <Card title="Sensitivity: merchants × daily deliveries → monthly operating profit" fold className="xl:col-span-2" label="simulated">
          <Table head={["Merchants", "Deliveries/day", "Operating profit", "Founder income", "Courier net/h", "Unfulfilled"]} rows={grid.map((g) => [g.merchants, g.dailyDeliveries,
            <span key="p" className={g.monthlyOperatingProfitCents >= 0 ? "text-signal" : "text-rose-300"}>{usd(g.monthlyOperatingProfitCents)}</span>, usd(g.founderIncomeCents), usd(g.courierNetHourlyCents), `${Math.round(g.unfulfilledShare * 100)}%`])} />
        </Card>
        <BreakEvenMap />
        <Card title="Saved scenarios" fold note={runs.length} className="xl:col-span-3" label="simulated">
          <Table head={["Name", "Saved", "Operating profit", "Courier net/h", "Break-even/day"]} empty="No saved scenarios." rows={runs.map((x) => [x.name, x.created_at.toISOString().slice(0, 16).replace("T", " "), usd(x.summary.operatingProfitCents), usd(x.summary.courierNetHourlyCents), x.summary.breakEvenDaily ?? "—"])} />
        </Card>
      </div>
    </>
  );
}

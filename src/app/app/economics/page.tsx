import Link from "next/link";
import { asUser } from "@/server/auth";
import { economicsInputs } from "@/server/services/economics";
import { requirePlatformRole } from "@/server/guards";
import {
  calculationBridge, calculators, compareModels, densityBenchmark, scenarioGrid, targetRequirements, INCOME_TARGETS_CENTS, METRIC_LABELS, OPERATING_MODELS, reconcileReported, sensitivity, SENSITIVITY_AXES, stressTest, validateAssumptions,
  fixedOverheadCents, type FounderMetrics,
} from "@/domains/economics/founder";
import { DENSITY_POLICY_V1, simulate } from "@/domains/simulation/sim";
import { drivingScenarios, evidenceOf, expensesByEvidence, leversFor, sensitivityMatrix, DRIVING_HOURS_PER_WEEK, EVIDENCE_CLASSES, SUSTAINABILITY_LIMITS } from "@/domains/economics/sustainability";
import { Badge, Button, Card, DataLabel, PageHeader, Stat, Stats, Table, usd } from "../../_ui/ui";

type SP = Record<string, string | string[] | undefined>;
const fmt = (k: keyof FounderMetrics, v: number | null) => (v === null ? "—" : k === "founderWorkingHours" ? `${v} h` : usd(v));
const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;

export default async function Economics({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  await requirePlatformRole(["owner", "admin", "finance"]);
  const { base, assumptions, all, model } = await asUser((q) => economicsInputs(q, sp));
  const models = compareModels(base, assumptions);
  const calc = calculators(base, assumptions, model);
  const recon = reconcileReported();
  const targets = targetRequirements(base, assumptions);
  const scen = scenarioGrid(base, assumptions);
  const bridge = calculationBridge(base, assumptions, 50);
  const stress = stressTest(base, assumptions, model);
  // B76 founder sustainability: driving budgets per week, workload model, minimum sustainable configuration per objective
  const sustain = sensitivityMatrix(assumptions);
  const driving = drivingScenarios(45, 22, assumptions);
  const lever = leversFor(650000, SUSTAINABILITY_LIMITS.maxFounderDrivingHoursPerWeek, { dailyDeliveries: 45, merchants: 8, operatingDays: 22 }, assumptions);
  const byEvidence = expensesByEvidence(assumptions);
  const days = Number(sp.days_axis ?? base.operatingDaysPerMonth), density = Number(sp.density_axis ?? base.scheduledRouteDensity);
  const grid = sensitivity({ ...base, operatingDaysPerMonth: days }, assumptions, model, { merchants: SENSITIVITY_AXES.merchants, density: [density] });
  const bench = [densityBenchmark(base, DENSITY_POLICY_V1), densityBenchmark({ ...base, scheduledShare: 0.3, priceOverrideCents: 1199 }, DENSITY_POLICY_V1)];
  const drillDay = Math.min(Math.max(Number(sp.day ?? 1), 1), base.operatingDaysPerMonth);
  const drill = simulate({ ...OPERATING_MODELS[model].apply(base), fixedOverheadMonthlyCents: fixedOverheadCents(assumptions), collectRoutes: true, density: DENSITY_POLICY_V1 })
    .routes.filter((r) => r.day === drillDay);
  const issues = validateAssumptions(assumptions, base.vehicleCostCentsPerMile);
  const qs = new URLSearchParams(Object.entries(sp).filter(([, v]) => typeof v === "string") as [string, string][]).toString();
  const exp = (kind: string) => `/app/economics/export?kind=${kind}${qs ? `&${qs}` : ""}`;
  return (
    <>
      <PageHeader title="Founder economics" subtitle="One versioned assumptions registry, three operating models, 18 metrics, sensitivity, stress and decision calculators. Every figure is simulated from labelled assumptions — none is an actual result.">
        <DataLabel kind="simulated" />
      </PageHeader>
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Inputs" label="assumption">
          <form className="grid grid-cols-2 gap-2" method="get">
            <label className="col-span-2">Assumption set<select name="assumptions" defaultValue={assumptions.version}>
              {all.map((a) => <option key={a.version} value={a.version}>{a.label}{a.status === "active" ? " (active)" : ""}</option>)}</select></label>
            <label>Model<select name="model" defaultValue={model}>{Object.entries(OPERATING_MODELS).map(([k, m]) => <option key={k} value={k}>{m.label.split(" (")[0]}</option>)}</select></label>
            <label>Deliveries / day<input name="dailyDeliveries" type="number" min={1} max={300} defaultValue={base.dailyDeliveries} /></label>
            <label>Merchants<input name="merchants" type="number" min={1} max={50} defaultValue={base.merchants} /></label>
            <label>Operating days<input name="operatingDaysPerMonth" type="number" min={1} max={31} defaultValue={base.operatingDaysPerMonth} /></label>
            <label>Scheduled share<input name="scheduledShare" type="number" step="0.05" min={0} max={1} defaultValue={base.scheduledShare} /></label>
            <label>Orders / scheduled route<input name="scheduledRouteDensity" type="number" step="0.5" min={1} max={8} defaultValue={base.scheduledRouteDensity} /></label>
            <label>Founder driving h/day<input name="founderHoursPerDay" type="number" step="0.5" min={0} max={12} defaultValue={base.founderHoursPerDay} /></label>
            <label>Starting cash (¢)<input name="startingCashCents" type="number" step="10000" defaultValue={base.startingCashCents} /></label>
            <Button className="col-span-2">Recalculate</Button>
          </form>
          <p className="mt-3 text-xs text-quiet">Seed {base.seed} · {base.pricing?.version} · {base.compensation?.version} · fixed overhead {usd(fixedOverheadCents(assumptions))}/mo</p>
          <div className="mt-2 flex flex-wrap gap-2 text-xs">
            {["models", "sensitivity", "stress", "reconciliation", "routes"].map((k) => <a key={k} className="text-accent" href={exp(k)} download>CSV · {k}</a>)}
          </div>
        </Card>
        <Card title="Operating models · 18 metrics (monthly)" className="xl:col-span-2" label="simulated">
          <Table head={["Metric", ...models.map((m) => m.label.split(" (")[0])]} rows={(Object.keys(METRIC_LABELS) as (keyof FounderMetrics)[]).map((k) => [
            METRIC_LABELS[k], ...models.map((m) => <span key={m.model} className={`tabular-nums ${m.model === model ? "text-accent" : ""}`}>{fmt(k, m.metrics[k] as number | null)}</span>)])} />
          <div className="mt-3 grid grid-cols-3 gap-2 text-xs text-quiet">
            {models.map((m) => <div key={m.model}>{m.model}: break-even {m.breakEvenDaily ?? "—"}/day · unfulfilled {pct(m.unfulfilledShare)} · {m.deliveriesPerHour} deliv/h · courier net {usd(m.courierNetHourlyCents)}/h</div>)}
          </div>
        </Card>
        <Card title="Decision calculators" className="xl:col-span-2" label="simulated">
          <Stats label="Key figures" cols="md:grid-cols-4">
            <Stat label="Break-even" value={`${calc.breakEven.dailyDeliveries ?? "—"}/day`} hint={`${calc.breakEven.perMerchantDaily ?? "—"} per merchant/day`} />
            <Stat label="Founder income now" value={usd(calc.founderIncome.currentCents)} hint={`${usd(calc.founderIncome.hourlyCents)}/h effective`} tone={calc.founderIncome.currentCents >= 650000 ? "good" : "warn"} />
            <Stat label="Month-1 cash need" value={usd(calc.cashRunway.month1RequirementCents)} hint={calc.cashRunway.runwayMonths === null ? "self-funding after working capital" : `${calc.cashRunway.runwayMonths} months runway`} />
            <Stat label="Top merchant share" value={pct(calc.merchantConcentration.topShare)} tone={calc.merchantConcentration.risk === "high" ? "bad" : calc.merchantConcentration.risk === "medium" ? "warn" : "good"} hint={`if lost: ${usd(calc.merchantConcentration.operatingProfitIfTopLostCents)} profit`} />
          </Stats>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <Table head={["Founder income target", "Deliveries/day", "Per merchant/day"]} rows={calc.minimumMerchantCommitment.map((t) => [usd(t.targetCents), t.dailyDeliveries ?? "not reached ≤400", t.perMerchantDaily ?? "—"])} />
            <Table head={["Month", "Deliveries/day", "Contribution", "Op. profit", "Cash"]} rows={calc.contributionForecast.map((r) => [r.month, r.dailyDeliveries, usd(r.routeContributionCents), usd(r.operatingProfitCents), usd(r.cumulativeCashCents)])} />
          </div>
          <p className="mt-2 text-xs text-quiet">Capacity: {calc.requiredCapacity.courierHoursPerDay} courier-hours/day, founder {calc.requiredCapacity.founderHoursPerDay} h/day, ≈{calc.requiredCapacity.couriersAt6hShifts} courier(s) on 6 h shifts; unfulfilled {pct(calc.requiredCapacity.unfulfilledShare)}.</p>
        </Card>
        <Card title="Reconciliation of reported results (L11)" fold label="simulated">
          <Table head={["Per day", "Reported", "Reproduced", "Founder econ. income"]} rows={recon.rows.map((r) => [r.daily, usd(r.reportedCents), <span key="r" className={r.withinOneDollar ? "text-signal" : "text-red-300"}>{usd(r.reproducedCents)}</span>, usd(r.founderEconomicIncomeCents)])} />
          <p className="mt-3 text-xs text-soft"><Badge tone={recon.claim50.holds ? "good" : "bad"}>{recon.claim50.holds ? "claim holds" : "claim does not hold"}</Badge> {recon.claim50.explanation}</p>
          <p className="mt-2 text-2xs text-quiet">{recon.basis}</p>
        </Card>
        <Card title={`Sensitivity · ${days} days · density ${density}`} fold={!sp.days_axis && !sp.density_axis} className="xl:col-span-2" label="simulated">
          <form method="get" className="mb-3 flex flex-wrap items-end gap-2">
            {Object.entries(sp).filter(([k, v]) => typeof v === "string" && !["days_axis", "density_axis"].includes(k)).map(([k, v]) => <input key={k} type="hidden" name={k} value={v as string} />)}
            <label>Operating days<select name="days_axis" defaultValue={String(days)}>{SENSITIVITY_AXES.operatingDays.map((d) => <option key={d}>{d}</option>)}</select></label>
            <label>Density (orders/route)<select name="density_axis" defaultValue={String(density)}>{SENSITIVITY_AXES.density.map((d) => <option key={d}>{d}</option>)}</select></label>
            <Button variant="ghost">Slice</Button>
          </form>
          <Table head={["Deliveries/day", "Op. profit", "Founder income", "Deliv/h", ...SENSITIVITY_AXES.merchants.map((m) => `${m} m: top share`)]}
            rows={SENSITIVITY_AXES.dailyDeliveries.map((dd) => {
              const row = grid.filter((c) => c.dailyDeliveries === dd);
              const c0 = row[0]!;
              return [dd, <span key="p" className={c0.operatingProfitCents >= 0 ? "text-signal" : "text-red-300"}>{usd(c0.operatingProfitCents)}</span>, usd(c0.founderEconomicIncomeCents), c0.deliveriesPerHour,
                ...row.map((c) => `${pct(c.topMerchantShare)} · ${Math.round((dd / c.merchants) * 10) / 10}/m`)];
            })} />
          <p className="mt-2 text-xs text-quiet">Merchant columns show concentration (Zipf volume shares) and required orders per merchant per day. The full 12×8×4×5 matrix is in the sensitivity CSV.</p>
        </Card>
        <Card title="Stress scenarios" fold label="simulated">
          <Table head={["Scenario", "Op. profit", "Δ", "Founder income"]} rows={stress.map((s) => [s.label, usd(s.operatingProfitCents),
            <span key="d" className={s.deltaOperatingProfitCents < 0 ? "text-red-300" : "text-soft"}>{usd(s.deltaOperatingProfitCents)}</span>, usd(s.founderEconomicIncomeCents)])} />
        </Card>
        <Card title="Route density benchmark (B24, identical seed)" fold className="xl:col-span-2" label="simulated">
          <Table head={["Scenario", "Policy", "Op. profit", "Deliv/h", "Deadhead", "Courier net/h", "Approved", "Repriced", "Deferred", "Rejected", "Neg. routes (after failures)"]}
            rows={bench.flatMap((b, i) => (["before", "after"] as const).map((w) => {
              const x = b[w];
              return [i === 0 ? "Base inputs" : "Under-priced on-demand ($11.99, 30% scheduled)", w === "before" ? "baseline" : "density v1", usd(x.operatingProfitCents), x.deliveriesPerHour, pct(x.deadheadRatio),
                usd(x.courierNetHourlyCents), x.decisions.approvedRoutes, x.decisions.repricedRoutes, x.decisions.deferredOrders, x.decisions.rejectedOrders, x.negativeRoutesAfterFailures];
            }))} />
          <p className="mt-2 text-xs text-quiet">Density v1 clusters by zone and hour slot, chains same-zone routes (backhaul), bills waiting beyond the included minutes and revalidates economics before dispatch. Repricing assumes the merchant accepts a quote up to 1.5× — unvalidated (BLK-006). Courier pay never falls below floors (min margin over floor: {usd(Math.min(bench[0]!.after.minPayOverFloorCents, bench[1]!.after.minPayOverFloorCents))}).</p>
        </Card>
        <Card title={`Route drill-down · day ${drillDay} · model ${model}`} fold={!sp.day} label="simulated">
          <form method="get" className="mb-2 flex items-end gap-2">
            {Object.entries(sp).filter(([k, v]) => typeof v === "string" && k !== "day").map(([k, v]) => <input key={k} type="hidden" name={k} value={v as string} />)}
            <label>Day<input name="day" type="number" min={1} max={base.operatingDaysPerMonth} defaultValue={drillDay} /></label><Button variant="ghost">Show</Button>
          </form>
          <Table head={["Orders", "Zone", "Mi", "Min", "Pay", "Floor", "Contribution", "Decision"]} empty="No routes." rows={drill.slice(0, 40).map((r) => [r.orders, r.zone ?? "—", r.loadedMiles + r.repositionMiles,
            r.minutes, usd(r.payCents), usd(r.floorPayCents), usd(r.contributionCents), r.unfulfilled ? "unfulfilled" : r.decision])} />
        </Card>
        <Card title="Founder income targets by operating model (B63)" className="xl:col-span-3" label="simulated">
          <Table label="Income targets by model" head={["Model", "Break-even", ...INCOME_TARGETS_CENTS.map((t) => `${usd(t)}/mo`)]}
            rows={targets.map((m) => [m.model, m.breakEvenDaily === null ? "not reached" : `${m.breakEvenDaily}/day`,
              ...m.targets.map((t) => t.reachable ? <span key={t.targetCents} className="text-xs">{t.daily}/day · {t.merchantsNeeded} merchants · {t.founderHoursPerMonth} h/mo · WC {usd(t.workingCapitalCents)}</span>
                : <Badge key={t.targetCents} tone="bad">not reachable</Badge>)])} />
          <p className="mt-2 text-xs text-quiet">Merchants assume {Math.round((base.dailyDeliveries / Math.max(base.merchants, 1)) * 10) / 10} orders per merchant per day (current inputs). No volume guarantees personal income: these are simulated thresholds under the assumptions below.</p>
          <div className="mt-4"><Table label="Scenario comparison" head={["Daily", "Model", "Revenue", "Contribution / delivery", "Fixed cost / delivery", "Break-even price", "Operating profit", "Founder income", "Founder h/mo", "Unserved"]}
            rows={scen.filter((r) => r.model === model).map((r) => [r.daily, r.model, usd(r.revenueCents), usd(r.contributionPerDeliveryCents), usd(r.fixedCostPerDeliveryCents),
              r.breakEvenPriceCents === null ? "—" : usd(r.breakEvenPriceCents), usd(r.operatingProfitCents), usd(r.founderEconomicIncomeCents), r.founderWorkingHours,
              r.unfulfilledShare > 0.05 ? <Badge key="u" tone="warn">{pct(r.unfulfilledShare)}</Badge> : pct(r.unfulfilledShare)])} /></div>
          <div className="mt-4"><Table label="Bridge from the legacy 50/day estimate" head={["Bridge step (model B, 50/day)", "Amount"]}
            rows={[...bridge.steps.map((b) => [b.step, usd(b.cents)]), [<strong key="t">Founder economic income</strong>, <strong key="v">{usd(bridge.founderEconomicIncomeCents)}</strong>]]} /></div>
        </Card>
        <Card title="Founder sustainability (B76)" fold className="xl:col-span-3" label="simulated">
          <p className="mb-2 text-xs text-quiet">Sustainable = founder driving ≤ {SUSTAINABILITY_LIMITS.maxFounderDrivingHoursPerWeek} h/week, total ≤ {SUSTAINABILITY_LIMITS.maxFounderTotalHoursPerWeek} h/week (driving + administration, acquisition, support, reconciliation, intervention), unserved ≤ 2%, courier net ≥ $20/h, ≤ {SUSTAINABILITY_LIMITS.maxDeliveriesPerMerchantDay} deliveries/merchant/day, no operating loss. Founder drives first within the weekly budget.</p>
          <Table label="Minimum sustainable configuration" head={["Income objective", ...DRIVING_HOURS_PER_WEEK.map((h) => `${h} h/wk driving`)]}
            rows={[300000, 500000, 650000, 800000, 1000000].map((t) => [`${usd(t)}/mo`, ...DRIVING_HOURS_PER_WEEK.map((h) => {
              const m = sustain.find((x) => x.targetCents === t && x.drivingHoursPerWeek === h)!;
              return m.reachable ? <span key={h} className="text-xs">{m.config!.dailyDeliveries}/day · {m.config!.merchants} merchants · {m.config!.operatingDays} days · {m.config!.founderTotalHoursPerWeek} h/wk</span>
                : <span key={h} className="text-xs" title={m.blockingReasons.join(" | ")}><Badge tone="bad">not sustainable</Badge>{m.ignoringFounderHours ? ` ${m.ignoringFounderHours.dailyDeliveries}/day needs ${m.ignoringFounderHours.founderTotalHoursPerWeek} h/wk` : " not reachable ≤ 100/day"}</span>;
            })])} />
          <div className="mt-4"><Table label="Founder driving scenarios" head={["Driving budget", "Driven h/wk", "Other work h/wk", "Total h/wk", "Third-party couriers", "Founder driving pay", "Founder vehicle", "Operating profit", "Distributable", "Founder income", "Effective $/h", ""]}
            rows={driving.map((x) => [`${x.drivingHoursPerWeek} h/wk`, x.founderDrivingHoursPerWeek, x.founderWorkloadHoursPerWeek, x.founderTotalHoursPerWeek, usd(x.thirdPartyCourierCents),
              usd(x.founderDrivingCompCents), usd(x.founderVehicleCents), usd(x.operatingProfitCents), usd(x.distributableCents), usd(x.founderEconomicIncomeCents),
              x.effectiveFounderHourlyCents === null ? "—" : usd(x.effectiveFounderHourlyCents),
              x.sustainable ? <Badge key="s" tone="good">sustainable</Badge> : <span key="s" title={x.violations.join("; ")}><Badge tone="warn">over limits</Badge></span>])} /></div>
          <div className="mt-4"><Table label="What closes the $6,500 gap" head={[`Lever (from 45/day · 8 merchants · 22 days · ${SUSTAINABILITY_LIMITS.maxFounderDrivingHoursPerWeek} h/wk driving: ${usd(lever.reference.founderEconomicIncomeCents)}/mo)`, "Required change", "Blocked by"]}
            rows={lever.levers.map((l) => [l.lever.replace("_", " "), l.required, (l.blockedBy ?? []).join("; ") || "—"])} /></div>
          <p className="mt-2 text-xs text-quiet">Founder driving pay is a business expense inside courier pay and is added back once in founder income; founder vehicle costs are founder-borne. Expense evidence: {EVIDENCE_CLASSES.map((c) => `${c} ${byEvidence[c].lines} line(s), ${usd(byEvidence[c].fixedMonthlyCents)}/mo fixed`).join(" · ")}. Courier pay is never a lever.</p>
        </Card>
        <Card title="Assumptions registry" fold className="xl:col-span-3" label="assumption">
          <p className="mb-2 text-xs text-quiet">{assumptions.label} · <code>{assumptions.version}</code> · {issues.length === 0 ? <Badge tone="good">no double counting</Badge> : issues.map((i) => <Badge key={i.message} tone={i.severity === "error" ? "bad" : "warn"}>{i.message}</Badge>)}</p>
          <Table head={["Category", "Scope", "Basis", "Evidence", "Amount", "Note"]} rows={assumptions.lines.map((l) => [l.category.replaceAll("_", " "), l.scope, l.basis.replaceAll("_", " "), evidenceOf(l, assumptions),
            l.basis === "founder_per_mile" ? `${l.amountCents}¢/mi` : l.basis === "pricing_policy" ? "per pricing policy" : l.basis === "working_capital_rate" ? `${l.amountCents} bps/yr` : usd(l.amountCents), <span key="n" className="text-quiet">{l.note}</span>])} />
          <p className="mt-2 text-xs text-quiet">Reserve target {assumptions.reserveMonthsOfFixedOverhead} months of overhead (built over {assumptions.reserveBuildMonths} months) · tax set-aside {assumptions.taxSetAsideBps / 100}% · tips {usd(assumptions.tipCentsPerDelivery)}/delivery (no data).
            Targets ($6,500/mo founder income, ≥$20/h courier net, ≥3 deliveries/h, ≤20% empty miles) are targets, not achievements. <Link className="text-accent" href="/app/hq">Command center →</Link></p>
        </Card>
      </div>
    </>
  );
}

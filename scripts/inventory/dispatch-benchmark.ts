/**
 * B73: wave vs capacity-aware dispatch on identical demand (same seeds, couriers, shifts, pricing, compensation).
 * Writes docs/execution/evidence/dispatch-benchmark.json and docs/execution/DISPATCH-BENCHMARK.md. Every run is reported,
 * including the ones where the new engine is worse. Distances are APPROXIMATE (L28); acceptance is assumed for both engines.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { compareDispatch, runEngine, BENCHMARK_DEFAULT, type EngineResult } from "../../src/domains/simulation/dispatch-benchmark";
import { DENSITY_DEFAULT, ON_TIME_DEFAULT } from "../../src/domains/dispatch/capacity-aware";
import { PILOT_COMPENSATION_V3 } from "../../src/domains/pricing/policy";

const CHOSEN = [7, 11, 19], HELD_OUT = [23, 31, 43, 59], COURIERS = [4, 6], PROMISE = 1.5, SETS = [["chosen on", CHOSEN], ["held out", HELD_OUT]] as const;
/** Every simulated run by name. Each depends on its own settings only, so they are spread over four processes; the order of work cannot change a result. */
const VARIANTS = {
  base: { seeds: CHOSEN, both: true, cfg: {} },                                                     // B73
  v3: { seeds: CHOSEN, both: true, cfg: { compensation: PILOT_COMPENSATION_V3 } },                  // B74: the draft policy (working-hour floor incl. attributable return)
  before: { seeds: HELD_OUT, both: false, cfg: {} },
  fuller: { seeds: [...CHOSEN, ...HELD_OUT], both: false, cfg: { density: DENSITY_DEFAULT } },      // B109
  late_control: { seeds: [...CHOSEN, ...HELD_OUT], both: false, cfg: { onTime: ON_TIME_DEFAULT } }, // B117
  kept_times: { seeds: [...CHOSEN, ...HELD_OUT], both: false, cfg: { onTime: ON_TIME_DEFAULT, promisePerHour: PROMISE } }, // B116 + B117
} as const;
type Name = keyof typeof VARIANTS;
type Run = { wave?: EngineResult; capacity: EngineResult; tradeoffs?: string[] };
const jobs = (Object.keys(VARIANTS) as Name[]).flatMap((v) => VARIANTS[v].seeds.flatMap((seed) => COURIERS.map((couriers) => ({ key: `${v}/${seed}/${couriers}`, v, seed, couriers }))));
const share = process.argv[2];
if (share !== undefined) {
  const out: Record<string, Run> = {};
  for (const [i, j] of jobs.entries()) if (i % 4 === Number(share)) {
    const cfg = { ...BENCHMARK_DEFAULT, seed: j.seed, couriers: j.couriers, ...VARIANTS[j.v].cfg };
    if (VARIANTS[j.v].both) { const r = compareDispatch(cfg); out[j.key] = { wave: r.wave, capacity: r.capacity, tradeoffs: r.tradeoffs }; } else out[j.key] = { capacity: runEngine("capacity", cfg) };
  }
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
  await new Promise(() => {});
}
const results: Record<string, Run> = Object.assign({}, ...await Promise.all([0, 1, 2, 3].map((n) => new Promise<object>((ok, no) => {
  const p = spawn(process.execPath, [...process.execArgv, process.argv[1]!, String(n)], { stdio: ["ignore", "pipe", "inherit"] }); let out = "";
  p.stdout.on("data", (d) => (out += d)); p.on("error", no); p.on("close", (c) => c === 0 ? ok(JSON.parse(out) as object) : no(new Error(`benchmark part ${n} failed`)));
}))));
const get = (v: Name, seed: number, k: number) => results[`${v}/${seed}/${k}`]!;
const today = (seed: number, k: number) => ((CHOSEN as number[]).includes(seed) ? get("base", seed, k) : get("before", seed, k)).capacity;
const each = <T>(seeds: readonly number[], fn: (seed: number, couriers: number) => T) => seeds.flatMap((seed) => COURIERS.map((k) => fn(seed, k)));

const runs = each(CHOSEN, (seed, couriers) => { const r = get("base", seed, couriers); return { seed, couriers, wave: r.wave!, capacity: r.capacity, tradeoffs: r.tradeoffs! }; });
const v3 = each(CHOSEN, (seed, couriers) => { const r = get("v3", seed, couriers); return { seed, couriers, capacity: r.capacity, wave: r.wave! }; });
const usd = (c: number) => `$${(c / 100).toFixed(2)}`;
// The settings were chosen on seeds 7/11/19 and are judged on seeds they have not seen.
const fuller = SETS.flatMap(([set, seeds]) => each(seeds, (seed, couriers) => ({ set, seed, couriers, before: today(seed, couriers), after: get("fuller", seed, couriers).capacity })));
const kept = SETS.flatMap(([set, seeds]) => each(seeds, (seed, couriers) => ({ set, seed, couriers, before: today(seed, couriers), late_control: get("late_control", seed, couriers).capacity, both: get("kept_times", seed, couriers).capacity })));
const avg = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / xs.length;
const fullerRows = (["chosen on", "held out"] as const).flatMap((set) => [4, 6].flatMap((k) => (["before", "after"] as const).map((w) => {
  const e = fuller.filter((f) => f.set === set && f.couriers === k).map((f) => f[w]);
  return `| ${set} | ${k} | ${w} | ${avg(e.map((x) => x.deliveriesPerEngagedHour)).toFixed(2)} | ${avg(e.map((x) => x.ordersPerRoute)).toFixed(2)} | ${avg(e.map((x) => x.orders.completed)).toFixed(1)} | ${avg(e.map((x) => x.orders.delayed)).toFixed(1)} | ${avg(e.map((x) => x.orders.unserved)).toFixed(1)} | ${usd(avg(e.map((x) => x.courier.netPerEngagedHourInclReturnCents)))} | ${Math.min(...e.map((x) => x.courier.minPayOverFloorCents))}¢ | ${usd(avg(e.map((x) => x.contributionCents)))} |`;
})));
const lateShare = (es: EngineResult[]) => es.reduce((a, e) => a + e.orders.delayed, 0) / es.reduce((a, e) => a + e.orders.delayed + e.orders.completed, 0);
const keptRows = SETS.flatMap(([set]) => COURIERS.flatMap((k) => ([["before", "before"], ["late_control", "late control"], ["both", "late control + delivery times"]] as const).map(([w, label]) => {
  const e = kept.filter((f) => f.set === set && f.couriers === k).map((f) => f[w]), b = w === "both" ? e.map((x) => x.booking) : [];
  return `| ${set} | ${k} | ${label} | ${(lateShare(e) * 100).toFixed(0)}% | ${avg(e.map((x) => x.orders.completed)).toFixed(1)} | ${avg(e.map((x) => x.orders.delayed)).toFixed(1)} | ${avg(e.map((x) => x.orders.unserved)).toFixed(1)} | ${b.length ? avg(b.map((x) => x.moved)).toFixed(1) : "n/a"} | ${b.length ? avg(b.map((x) => x.declined)).toFixed(1) : "n/a"} | ${avg(e.map((x) => x.deliveriesPerEngagedHour)).toFixed(2)} | ${usd(avg(e.map((x) => x.courier.netPerEngagedHourInclReturnCents)))} | ${Math.min(...e.map((x) => x.courier.minPayOverFloorCents))}¢ | ${usd(avg(e.map((x) => x.contributionCents)))} |`;
})));
const row = (seed: number, k: number, e: EngineResult) => `| ${seed} | ${k} | ${e.engine} | ${e.orders.completed} | ${e.orders.delayed} | ${e.orders.carried} | ${e.orders.rejected} | ${e.orders.unserved} | ${e.routes} | ${e.ordersPerRoute} | ${e.deliveriesPerEngagedHour} | ${(e.utilization * 100).toFixed(1)}% | ${(e.emptyMileShare * 100).toFixed(1)}% | ${usd(e.courier.netPerEngagedHourInclReturnCents)} | ${usd(e.courier.netPerAvailableHourCents)} | ${e.courier.minPayOverFloorCents}¢ | ${usd(e.contributionCents)} |`;
const table = [
  "| Seed | Couriers | Engine | Completed | Delayed | Carried | Rejected | Unserved | Routes | Orders/route | Deliveries/engaged h | Utilization | Empty miles | Courier net/engaged h incl. return | Courier net/available h | Min pay over floor | Contribution |",
  "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ...runs.flatMap((r) => [row(r.seed, r.couriers, r.wave), row(r.seed, r.couriers, r.capacity)]),
];
const lines = [
  "# Dispatch benchmark: wave vs capacity-aware (B73, L32)",
  "",
  `Generated by \`scripts/inventory/dispatch-benchmark.ts\`. ${BENCHMARK_DEFAULT.days} days, ${BENCHMARK_DEFAULT.ordersPerDay} orders/day, identical demand per seed for both engines, same pricing and compensation policy, couriers on 08:30–18:00 shifts.`,
  "",
  "**Scope.** This is a model, not a measurement:",
  "- distances are APPROXIMATE (haversine × detour factor; no road network, L28);",
  "- a free, eligible courier is assumed to accept in both engines;",
  "- demand geography is the B62 density experiment (six San Antonio zones, Zipf merchants, 8% cross-city).",
  "",
  "Buckets:",
  "- **completed:** delivered by the original window end;",
  "- **delayed:** delivered after it;",
  "- **carried:** carry-overs to the next day (an order can carry more than once);",
  "- **rejected:** no feasible single-order route, or never passed the economics gate;",
  "- **unserved:** still pending at the end of the horizon.",
  "",
  "Courier net is pay minus vehicle cost per mile, tips excluded. *Incl. return* charges the end-of-day return home to the courier.",
  "",
  ...table,
  "",
  "## Tradeoffs reported by the comparison",
  ...runs.map((r) => `- seed ${r.seed}, ${r.couriers} couriers: ${r.tradeoffs.length ? r.tradeoffs.join("; ") : "none"}`),
  "",
  "## B74: the same demand under the draft v3 policy (L26)",
  "",
  "pilot-courier-comp-v3 adds a binding floor of ≥ $20 net per working hour that includes the attributable return to base and expected merchant waiting.",
  "Prices are unchanged (pilot-pricing-v2). These rows show what activating v3 would cost the platform and pay couriers; v3 is a draft awaiting D-047.",
  "",
  table[0]!, table[1]!,
  ...v3.flatMap((r) => [row(r.seed, r.couriers, r.wave), row(r.seed, r.couriers, r.capacity)]),
  "",
  "## B109: fuller routes",
  "",
  `With the *Fuller routes* switch on, an order that would travel alone waits while it can still arrive at least ${DENSITY_DEFAULT.slackMinutes} minutes before its window ends. Averages per set of seeds; demand, prices and pay floors are identical before and after.`,
  "",
  "| Seeds | Couriers | Fuller routes | Deliveries/engaged h | Orders/route | On time | Late | Not served | Courier net/engaged h incl. return | Min pay over floor | Contribution |",
  "|---|---|---|---|---|---|---|---|---|---|---|",
  ...fullerRows,
  "",
  "**Reading it.** The gain is small, and it is not the way to 3 deliveries an hour. That number needs more orders per day, or several orders from the same pickup; a planner cannot create either.",
  "",
  "## B116 and B117: times that can be kept",
  "",
  `*Late control* lets a route leave with a smaller margin, never a loss, once an order is within ${ON_TIME_DEFAULT.riskMinutes} minutes of missing its time. *Delivery times* refuses a time that ${PROMISE} deliveries per courier hour cannot reach and books the next free one. Demand, prices and courier pay floors are identical in all rows; averages per set of seeds.`,
  "",
  "| Seeds | Couriers | Switches | Late | On time | Late orders | Not served | Given a later time | No time found | Deliveries/engaged h | Courier net/engaged h incl. return | Min pay over floor | Contribution |",
  "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ...keptRows,
  "",
  "**Reading it.** An order that was given a later time is measured against that later time, not the one first asked for: part of the gain is a more honest promise, not faster delivery. The simulation assumes every merchant accepts the later time; some will not, and those orders are lost. RelayGrid keeps less per order. Late deliveries stay far above the 5% target in every row.",
  "",
];
writeFileSync("docs/execution/evidence/dispatch-benchmark.json", JSON.stringify({ generated_by: "scripts/inventory/dispatch-benchmark.ts", distance_quality: "APPROXIMATE",
  acceptance: "assumed for a free eligible courier (both engines)", config: { ...BENCHMARK_DEFAULT, pricing: undefined, compensation: undefined }, runs, v3_draft_runs: v3, fuller_routes: fuller, kept_times: kept }, null, 2) + "\n");
writeFileSync("docs/execution/DISPATCH-BENCHMARK.md", lines.join("\n"));
console.log([...table, ...runs.map((r) => `${r.seed}/${r.couriers}: ${r.tradeoffs.join("; ")}`)].join("\n"));

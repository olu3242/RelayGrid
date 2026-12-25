import { afterAll, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { AFTER, BEFORE, compareDensity, DENSITY_EXPERIMENT_DEFAULT, generateDemand, runPolicy, type DensityComparison, type PolicyResult } from "@/domains/simulation/density-experiment";
import { PILOT_COMPENSATION } from "@/domains/pricing/policy";

const SEEDS = [7, 11, 23];
const runs: DensityComparison[] = SEEDS.map((seed) => compareDensity({ ...DENSITY_EXPERIMENT_DEFAULT, seed }));
const accounted = (r: PolicyResult) => r.demand.served + r.demand.outsideBoundary + r.demand.unroutable + r.demand.noCourier + r.demand.rejectedEconomics;

afterAll(async () => {
  await mkdir("docs/execution/evidence", { recursive: true });
  await writeFile("docs/execution/evidence/density-before-after.json", JSON.stringify({
    generated_by: "tests/unit/density-b62.test.ts", label: "SIMULATED demand on the real planner and pricing engine; distances APPROXIMATE (no road network)",
    runs: runs.map((r) => ({ seed: r.config.seed, before: { ...r.before, levers: undefined }, after: { ...r.after, levers: undefined }, delta: r.delta, tradeoffs: r.tradeoffs })) }, null, 2) + "\n");
});

describe("B62 density before/after on identical demand", () => {
  it("demand is a function of the seed only: both policies see the same orders", () => {
    const a = generateDemand({ ...DENSITY_EXPERIMENT_DEFAULT, seed: 7 }), b = generateDemand({ ...DENSITY_EXPERIMENT_DEFAULT, seed: 7 });
    expect(a).toEqual(b);
    for (const r of runs) expect(r.before.demand.demanded).toBe(r.after.demand.demanded);
    expect(generateDemand({ ...DENSITY_EXPERIMENT_DEFAULT, seed: 8 }).orders[0]!.dropoff).not.toEqual(a.orders[0]!.dropoff);
  });
  it("no hidden removal: every demanded order lands in exactly one bucket, in both policies", () => {
    for (const r of runs) for (const x of [r.before, r.after]) expect(accounted(x)).toBe(x.demand.demanded);
  });
  it("hard constraints hold in both: courier pay never below the floor, net per engaged hour never below the policy minimum", () => {
    for (const r of runs) for (const x of [r.before, r.after]) {
      expect(x.courier.minPayOverFloorCents).toBeGreaterThanOrEqual(0);
      expect(x.courier.minNetPerEngagedHourCents).toBeGreaterThanOrEqual(PILOT_COMPENSATION.params.min_est_net_hourly_cents - 1);
      expect(x.minSlackMinutes === null || x.minSlackMinutes >= 0).toBe(true);          // the planner never returns a missed window
    }
  });
  it("tradeoffs are reported exactly when they occur", () => {
    for (const r of runs) {
      expect(r.tradeoffs.some((t) => t.includes("fewer orders"))).toBe(r.after.demand.served < r.before.demand.served);
      expect(r.tradeoffs.some((t) => t.includes("courier net per engaged hour falls"))).toBe(r.after.courier.meanNetPerEngagedHourCents < r.before.courier.meanNetPerEngagedHourCents);
      expect(r.tradeoffs.some((t) => t.includes("tighter delivery slack"))).toBe((r.after.minSlackMinutes ?? Infinity) < (r.before.minSlackMinutes ?? Infinity));
    }
  });
  it("observed on these seeds: consolidation serves more demand at more deliveries per engaged hour and more contribution per DEMANDED order", () => {
    for (const r of runs) {
      expect(r.after.demand.served).toBeGreaterThan(r.before.demand.served);
      expect(r.after.deliveriesPerEngagedHour).toBeGreaterThan(r.before.deliveriesPerEngagedHour);
      expect(r.after.contributionPerDemandedOrderCents).toBeGreaterThan(r.before.contributionPerDemandedOrderCents);
    }
  });
  it("empty miles are labelled modelled, broken down, and not claimed as attainment", () => {
    for (const r of runs) for (const x of [r.before, r.after]) {
      expect(x.emptyMileShareLabel).toBe("modelled (APPROXIMATE distances)");
      expect(r.distanceQuality).toBe("APPROXIMATE");
      const b = x.emptyBreakdown;
      expect(Math.abs(b.deadheadToFirstPickup + b.betweenStopsUnloaded + b.endOfDayReturn - x.emptyMiles)).toBeLessThan(0.05);
      expect(x.modelled).toEqual({ deferral: false, liveTraffic: false, roadNetwork: false });
    }
  });
  it("each lever alone is measurable on the same demand (attribution)", () => {
    const cfg = { ...DENSITY_EXPERIMENT_DEFAULT, seed: 7 }, d = generateDemand(cfg);
    const base = runPolicy(cfg, d, BEFORE);
    for (const lever of ["consolidate", "chainBackhaul", "positionByDemand"] as const) {
      const one = runPolicy(cfg, d, { ...BEFORE, [lever]: true });
      expect(accounted(one)).toBe(base.demand.demanded);
    }
    expect(runPolicy(cfg, d, AFTER)).toEqual(runs[0]!.after);
  });
});

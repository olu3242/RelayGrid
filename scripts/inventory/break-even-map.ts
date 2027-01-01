/**
 * B126: at which size, with how many couriers and which delivery times does the pilot keep its promises and earn money?
 * Writes docs/execution/BREAK-EVEN.md, docs/execution/evidence/break-even-map.json and the short table the simulator page shows.
 * Simulated demand and approximate distances (L28); every run is reported, the bad ones too. Seeds are not those the engine was set on.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { BENCHMARK_DEFAULT, runEngine } from "../../src/domains/simulation/dispatch-benchmark";
import { DEFAULT_SCENARIO } from "../../src/domains/simulation/sim";
import { ON_TIME_DEFAULT } from "../../src/domains/dispatch/capacity-aware";
import { PILOT_COMPENSATION_V3 } from "../../src/domains/pricing/policy";

const ORDERS = [15, 30, 60], COURIERS = [4, 6, 8, 10], SEEDS = [31, 43], DAYS = BENCHMARK_DEFAULT.days;
const OFFERS = {
  mix: { label: "Today: 65% in 2 hours, the rest within 75 minutes", scheduledShare: 0.65, windowMinutes: 120 },
  two: { label: "2-hour times only", scheduledShare: 1, windowMinutes: 120 },
  four: { label: "4-hour times only", scheduledShare: 1, windowMinutes: 240 },
} as const;
const POLICIES = {
  v2: { label: "v2 (in force): $20 an hour without the drive back", cfg: {} },
  v3: { label: "v3 (draft, D-047): $20 an hour with the drive back", cfg: { compensation: PILOT_COMPENSATION_V3 } },
} as const;
type O = keyof typeof OFFERS;
type P = keyof typeof POLICIES;
const jobs = (Object.keys(POLICIES) as P[]).flatMap((policy) => (Object.keys(OFFERS) as O[]).flatMap((offer) => ORDERS.flatMap((orders) =>
  COURIERS.flatMap((couriers) => SEEDS.map((seed) => ({ policy, offer, orders, couriers, seed }))))));
type Run = (typeof jobs)[number] & { delivered: number; late: number; not_served: number; refused_when_booking: number; contribution_cents: number; net_engaged_cents: number; net_available_cents: number };

const share = process.argv[2];
if (share !== undefined) {
  const out: Run[] = [];
  for (const [i, j] of jobs.entries()) if ((i + Math.floor(i / 4)) % 4 === Number(share)) {           // big and small settings in every part
    const o = OFFERS[j.offer];
    const r = runEngine("capacity", { ...BENCHMARK_DEFAULT, seed: j.seed, couriers: j.couriers, ordersPerDay: j.orders, scheduledShare: o.scheduledShare, windowMinutes: o.windowMinutes,
      onTime: ON_TIME_DEFAULT, promisePerHour: 1.5, ...POLICIES[j.policy].cfg });
    out.push({ ...j, delivered: r.orders.completed + r.orders.delayed, late: r.orders.delayed, not_served: r.orders.unserved + r.orders.rejected, refused_when_booking: r.booking.declined,
      contribution_cents: r.contributionCents, net_engaged_cents: r.courier.netPerEngagedHourInclReturnCents, net_available_cents: r.courier.netPerAvailableHourCents });
  }
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
  await new Promise(() => {});
}
const part = (n: number) => new Promise<Run[]>((ok, no) => {
  const p = spawn(process.execPath, [...process.execArgv, process.argv[1]!, String(n)], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d)); p.on("error", no);
  p.on("close", (c) => (c === 0 ? ok(JSON.parse(out) as Run[]) : no(new Error(`map part ${n} failed`))));
});
const runs = (await Promise.all([0, 1, 2, 3].map(part))).flat();
const fixedPerDay = Math.round(DEFAULT_SCENARIO.fixedOverheadMonthlyCents / DEFAULT_SCENARIO.operatingDaysPerMonth);
const sum = (xs: Run[], k: "delivered" | "late" | "contribution_cents") => xs.reduce((a, x) => a + x[k], 0);
const avg = (xs: Run[], k: "net_engaged_cents" | "net_available_cents") => Math.round(xs.reduce((a, x) => a + x[k], 0) / xs.length);
const cells = jobs.filter((j) => j.seed === SEEDS[0]).map(({ policy, offer, orders, couriers }) => {
  const r = runs.filter((x) => x.policy === policy && x.offer === offer && x.orders === orders && x.couriers === couriers);
  const perDay = Math.round(sum(r, "contribution_cents") / (DAYS * SEEDS.length));
  return { policy, offer, orders, couriers, late_pct: Math.round((1000 * sum(r, "late")) / Math.max(sum(r, "delivered"), 1)) / 10,
    delivered_pct: Math.round((1000 * sum(r, "delivered")) / (orders * DAYS * SEEDS.length)) / 10,
    after_fixed_per_day_cents: perDay - fixedPerDay, net_engaged_cents: avg(r, "net_engaged_cents"), net_available_cents: avg(r, "net_available_cents") };
});
type Cell = (typeof cells)[number];
const usd = (c: number) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toFixed(0)}`, usd2 = (c: number) => `$${(c / 100).toFixed(2)}`;
const good = (c: Cell) => c.late_pct <= 5 && c.after_fixed_per_day_cents >= 0;
const words = (c: Cell) => `${good(c) ? "**yes** · " : ""}${c.late_pct}% late · ${c.delivered_pct}% delivered · ${usd(c.after_fixed_per_day_cents)} a day · courier ${usd2(c.net_available_cents)}/h on shift`;
const block = (policy: P, offer: O) => [`### ${OFFERS[offer].label} (courier pay ${policy})`, "", `| Orders a day | ${COURIERS.map((k) => `${k} couriers`).join(" | ")} |`, `|---|${COURIERS.map(() => "---|").join("")}`,
  ...ORDERS.map((o) => `| ${o} | ${COURIERS.map((k) => words(cells.find((x) => x.policy === policy && x.offer === offer && x.orders === o && x.couriers === k)!)).join(" | ")} |`), ""];
const labels = (x: Record<string, { label: string }>) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, v.label]));
writeFileSync("docs/execution/evidence/break-even-map.json", `${JSON.stringify({ seeds: SEEDS, days: DAYS, runs }, null, 1)}\n`);
writeFileSync("src/domains/simulation/break-even-map.json", `${JSON.stringify({ generated_by: "scripts/inventory/break-even-map.ts", fixed_per_day_cents: fixedPerDay, offers: labels(OFFERS), policies: labels(POLICIES), orders: ORDERS, couriers: COURIERS, cells })}\n`);
writeFileSync("docs/execution/BREAK-EVEN.md", [
  "# Break-even map (B126)", "", "Generated by `npx tsx scripts/inventory/break-even-map.ts`. Do not edit by hand.", "",
  `Simulated, not measured. ${SEEDS.length} random runs of ${DAYS} days per cell, approximate distances (L28), every courier accepts every offer, late control and keepable times on (1.5 deliveries per courier hour).`,
  `"Yes" means at most 5% late **and** money left after an assumed ${usd(DEFAULT_SCENARIO.fixedOverheadMonthlyCents)} a month of fixed costs (${usd2(fixedPerDay)} per working day). Founder pay is not in it.`, "",
  ...(Object.keys(POLICIES) as P[]).flatMap((p) => [`## Courier pay ${POLICIES[p].label}`, "", ...(Object.keys(OFFERS) as O[]).flatMap((o) => block(p, o))]),
  "## How to read this", "",
  "- \"On shift\" counts the waiting between routes. It is far below the $20 an hour a courier nets while working a route, and it falls as more couriers share the same orders.",
  "- A cell with few late orders can hide orders that were turned away: compare the delivered share.",
  "- D-047 (whether $20 an hour includes the drive back) is the owner's decision. Both versions are shown; only v2 is in force.", ""].join("\n"));
console.log(`break-even map: ${runs.length} runs, ${cells.filter(good).length} of ${cells.length} settings reach both targets`);

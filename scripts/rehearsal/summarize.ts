/** B69: per-model ranges across rehearsal runs -> docs/execution/evidence/seven-day-summary.json */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
const dir = "docs/execution/evidence";
const runs = readdirSync(dir).filter((f) => /^seven-day-[ABC]-run\d+\.json$/.test(f)).sort();
const byModel: Record<string, Record<string, unknown>[]> = {};
for (const f of runs) { const j = JSON.parse(readFileSync(`${dir}/${f}`, "utf8")); (byModel[j.model] ??= []).push(j); }
const range = (xs: number[]) => ({ min: Math.min(...xs), max: Math.max(...xs), mean: +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) });
const out: Record<string, unknown> = { generated_by: "scripts/rehearsal/summarize.ts", note: "ranges across independent runs; demand identical per model", models: {} };
for (const [m, js] of Object.entries(byModel)) {
  const week = js.map((j) => j.week as Record<string, number>);
  const keys = Object.keys(week[0]!).filter((k) => typeof week[0]![k] === "number");
  const couriers = (js[0]!.per_courier as { courier: string }[]).map((c) => c.courier);
  (out.models as Record<string, unknown>)[m] = {
    label: js[0]!.label, runs: js.length,
    week: Object.fromEntries(keys.map((k) => [k, range(week.map((w) => w[k]!).filter((x) => x !== null))])),
    per_courier: Object.fromEntries(couriers.map((c) => {
      const rows = js.map((j) => (j.per_courier as Record<string, number | string>[]).find((x) => x.courier === c)!);
      const ks = Object.keys(rows[0]!).filter((k) => typeof rows[0]![k] === "number");
      return [c, Object.fromEntries(ks.map((k) => [k, range(rows.map((r) => r[k] as number))]))];
    })),
  };
}
writeFileSync(`${dir}/seven-day-summary.json`, JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(Object.fromEntries(Object.entries(out.models as Record<string, { week: Record<string, unknown> }>).map(([m, v]) => [m, {
  completed: v.week.completed, checks: v.week.checks_passed, errors: v.week.errors, founder_mo: v.week.founder_earnings_monthly_equiv_cents }]))));

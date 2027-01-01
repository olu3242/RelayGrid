/**
 * B71 canonical traceability matrix, generated (never hand-maintained). For every public database command:
 *   persona (from the calling page/action path) → UI/API entry point → command → events it emits → subscriber (worker
 *   handler / agent) → tests that reference it → classification → release dependency.
 * Run against a migrated database: `scripts/with-db.sh npx tsx scripts/inventory/traceability.ts`
 * Output: docs/execution/TRACEABILITY-MATRIX.md and docs/execution/evidence/traceability.json
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { handlers } from "@/server/worker";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const sql = async <T>(t: string, p: unknown[] = []) => (await pool.query(t, p)).rows as T[];
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const read = (f: string) => ({ f, src: readFileSync(f, "utf8") });

const srcFiles = walk("src").filter((f) => /\.(ts|tsx)$/.test(f)).map(read);
const scriptFiles = walk("scripts").filter((f) => /\.(ts|sh)$/.test(f) && !f.includes("inventory/")).map(read);
const tests = walk("tests").filter((f) => /\.(ts|sql)$/.test(f)).map(read);
const kind = (f: string) => f.startsWith("tests/db/") ? "SQL" : f.startsWith("tests/integration/") ? "INT" : f.startsWith("tests/e2e/") || f.startsWith("tests/launch/") ? "E2E" : "UNIT";

const PERSONA_DIR: Record<string, string> = { hq: "HQ", economics: "HQ/finance", simulator: "HQ/finance", network: "HQ", agents: "HQ/ops", crm: "HQ/ops", readiness: "HQ",
  health: "HQ/ops", workflows: "HQ/ops", audit: "HQ", ops: "operations", finance: "finance", merchant: "merchant", courier: "courier", fleet: "fleet", customer: "customer",
  settings: "HQ", orders: "merchant / operations / finance / customer", account: "any signed-in", join: "invitee", invoices: "merchant / finance", privacy: "any signed-in", disabled: "invitee" };
function persona(f: string): string {
  const m = /src\/app\/app\/([a-z]+)\//.exec(f);
  if (m) return PERSONA_DIR[m[1]!] ?? m[1]!;
  if (f.startsWith("src/app/track/")) return "recipient (anonymous link)";
  if (f.startsWith("src/app/api/")) return "API";
  if (f === "src/app/actions.ts" || f === "src/app/page.tsx") return "public / any signed-in";
  if (f.startsWith("src/app/auth/")) return "identity";
  if (f.startsWith("src/server/worker")) return "worker";
  return "service";
}
// what a command depends on before it can be verified beyond local evidence
const DEPENDS: [RegExp, string][] = [[/payment|payout|provider_event|refund|capture/, "BLK-003 provider sandbox"], [/screening/, "BLK-004 screening provider"],
  [/invitation|identity|member|account_status|hq_access/, "BLK-001 hosted identity"], [/evidence|legal_hold|retention/, "BLK-001 hosted storage"],
  [/route|dispatch|offer|plan/, "L28 road network"], [/prospect|merchant_agreement|validation|commercial/, "BLK-006 real merchants"]];

// Commands a signed-in role may call that no screen and no server code of ours calls, each with the reason that is so (B102).
const NO_SCREEN: Record<string, string> = {
  create_payment_intent: "payments are simulated until a provider is certified (BLK-003)", reconcile_payment_intent: "payments are simulated until a provider is certified (BLK-003)",
  create_payout_instruction: "payouts go through screened, approved batches in Finance; a single ad-hoc payout is deliberately not offered",
  publish_agent_instructions: "agent instructions change with a reviewed release, next to the code that reads their output",
  save_financial_assumptions: "not offered: the economics pages read the one planning set that ships with the migrations; a new set is a reviewed change",
  set_readiness_status: "superseded by record_readiness_evidence, which the Readiness page uses" };

async function main() {
  const fns = await sql<{ fn: string; src: string; auth: boolean; anon: boolean; service: boolean }>(`
    select p.proname fn, p.prosrc src, has_function_privilege('authenticated', p.oid, 'execute') auth,
           has_function_privilege('anon', p.oid, 'execute') anon, has_function_privilege('service_role', p.oid, 'execute') service
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prokind = 'f' order by 1`);
  const topics = Object.keys(handlers);
  const rows = fns.map((f) => {
    const needle = new RegExp(`public\\.${f.fn}\\(`);
    const callers = srcFiles.filter((s) => needle.test(s.src)).map((s) => s.f);
    const scripts = scriptFiles.filter((s) => needle.test(s.src)).map((s) => s.f);
    const emits = [...new Set([...f.src.matchAll(/emit\(\s*'([a-z_]+\.[a-z_.]+)'/g)].map((m) => m[1]!))];
    const subs = emits.map((t) => topics.includes(t) ? t : topics.includes("order.status_changed") && t.startsWith("order.") ? "order.status_changed (fallback)" : null)
      .filter(Boolean) as string[];
    const tref = tests.filter((t) => new RegExp(`\\b${f.fn}\\(`).test(t.src)).map((t) => `${kind(t.f)} ${t.f.split("/").pop()}`);
    const tk = new Set(tref.map((x) => x.split(" ")[0]));
    const ui = callers.filter((c) => c.startsWith("src/app/"));
    const surface = ui.length ? [...new Set(ui.map(persona))].join(", ") : callers.length ? "server only (" + [...new Set(callers.map(persona))].join(", ") + ")" : scripts.length ? "scripts only" : "none";
    const cls = !tref.length ? "IMPLEMENTED" : /payment|payout|provider_event|screening/.test(f.fn) ? "SIMULATED_PROVIDER" : "VERIFIED_LOCAL";
    const dep = DEPENDS.find(([re]) => re.test(f.fn))?.[1] ?? "—";
    const grant = [f.anon && "anon", f.auth && "authenticated", f.service && "service_role"].filter(Boolean).join(", ") || "none";
    return { command: f.fn, grant, surface, entry: ui.map((c) => c.replace("src/app", "")), emits, subscribers: subs, tests: tref, test_kinds: [...tk].sort(),
      classification: cls, dependency: dep, ui_gap: f.auth && !callers.length && !f.fn.startsWith("my_") && !NO_SCREEN[f.fn] };
  });
  const gaps = rows.filter((r) => r.ui_gap);
  const noScreen = rows.filter((r) => NO_SCREEN[r.command]);
  const untested = rows.filter((r) => !r.tests.length);
  const count = (c: string) => rows.filter((r) => r.classification === c).length;
  writeFileSync("docs/execution/evidence/traceability.json", JSON.stringify({ generated_by: "scripts/inventory/traceability.ts", commands: rows.length, rows }, null, 2) + "\n");
  const md = `# Traceability matrix (B71, canonical)

Generated by \`scripts/inventory/traceability.ts\` from the migrated database (\`pg_proc\`, grants), the application source, the worker's subscriptions and the test suites. Regenerate it; do not edit it by hand.

**Classification** (verification scope is separate from implementation):
- **IMPLEMENTED:** exists, with no test referencing it.
- **VERIFIED_LOCAL:** at least one SQL, integration, unit or E2E test calls it. The same suites run in CI on every push.
- **SIMULATED_PROVIDER:** verified, but only against the in-repository provider.

No command is VERIFIED_SANDBOX or VERIFIED_HOSTED (BLK-001, BLK-003, BLK-004).

| Measure | Count |
|---|---|
| Public commands | ${rows.length} |
| VERIFIED_LOCAL | ${count("VERIFIED_LOCAL")} |
| SIMULATED_PROVIDER | ${count("SIMULATED_PROVIDER")} |
| IMPLEMENTED (untested) | ${count("IMPLEMENTED")} |
| Granted to signed-in users but with no UI entry point | ${gaps.length} |

## Commands granted to signed-in users without a UI entry point

Commands that our own server code calls for the signed-in person (worker, dispatch, pricing) are not listed: their surface is shown in the matrix. A command here needs a screen or a documented reason.

${gaps.length ? "" : "None."}${gaps.map((r) => `- \`${r.command}\` (${r.surface}; tests: ${r.test_kinds.join("/") || "none"})`).join("\n")}

## Deliberately without a screen

${noScreen.map((r) => `- \`${r.command}\`: ${NO_SCREEN[r.command]}`).join("\n")}

## Untested commands

${untested.length ? untested.map((r) => `- \`${r.command}\` (grant: ${r.grant}; surface: ${r.surface})`).join("\n") : "None."}

## Matrix

| Command | Grant | Persona / surface | Entry point | Emits | Subscriber | Tests | Class | Release dependency |
|---|---|---|---|---|---|---|---|---|
${rows.map((r) => `| \`${r.command}\` | ${r.grant} | ${r.surface} | ${r.entry.slice(0, 3).join("<br>") || "—"} | ${r.emits.join(", ") || "—"} | ${r.subscribers.join(", ") || "—"} | ${r.test_kinds.join("/") || "**none**"} (${r.tests.length}) | ${r.classification} | ${r.dependency} |`).join("\n")}
`;
  writeFileSync("docs/execution/TRACEABILITY-MATRIX.md", md);
  console.log(JSON.stringify({ commands: rows.length, verified: count("VERIFIED_LOCAL"), simulated: count("SIMULATED_PROVIDER"), untested: untested.length, ui_gaps: gaps.length }));
  await pool.end();
}
main().catch((e: unknown) => { console.error(e); process.exit(1); });

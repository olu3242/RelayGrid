/**
 * B56 automation inventory, generated from the system itself (never hand-maintained):
 *  - event subscriptions: the worker's `handlers` map, the database functions that emit each topic, the agent invoked
 *  - emitted topics with no subscriber (recorded and completed as "no handler": an audit trail, not automation)
 *  - timers: the steps of the worker's tick()
 *  - database triggers on public tables (synchronous automation inside the transaction)
 *  - agents: definitions, subscriptions and kill switch state
 *  - workflows: every WF step and its automation class
 *  - verification: which test files reference each item
 * Run against a migrated database: `scripts/with-db.sh npx tsx scripts/inventory/automation-inventory.ts`
 * Output: docs/AUTOMATION-INVENTORY.md and docs/execution/evidence/automation-inventory.json
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { handlers } from "@/server/worker";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const sql = async <T>(t: string, p: unknown[] = []) => (await pool.query(t, p)).rows as T[];

const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const testFiles = walk("tests").filter((f) => /\.(ts|sql)$/.test(f)).map((f) => ({ f, src: readFileSync(f, "utf8") }));
const testsFor = (needle: string) => testFiles.filter((t) => t.src.includes(needle)).map((t) => t.f.replace(/^tests\//, ""));
const worker = readFileSync("src/server/worker.ts", "utf8");

// what each subscriber is for (business purpose); the mechanics are read from the code and database below
const PURPOSE: Record<string, string> = {
  "order.status_changed": "Tell the requester about the order's progress (in-app capture); when an order becomes plannable, ATLAS proposes a planning run",
  "exception.opened": "CLARA drafts the customer/merchant communication and recovery recommendation for a new delivery exception",
  "prospect.created": "NEXUS scores a new merchant lead and proposes the next touch",
  "prospect.pipeline_changed": "Pricing assessment for a qualified prospect; follow-up draft for interest received or at-risk (drafts only, never sent)",
  "offer.rejected": "RELAY re-ranks the remaining couriers for the route (rejection is never penalized)",
  "offer.expired": "RELAY re-ranks after an offer lapses",
  "capacity.shortage": "PULSE forecasts the shortfall and recommends flexible capacity",
  "route.economics_rejected": "GUARDIAN explains why a route failed its economics and what would make it viable",
  "route.economics_deferred": "GUARDIAN explains a deferral and the batching that would rescue it",
  "route.contribution_shortfall": "GUARDIAN flags a route below the contribution minimum",
  "finance.reconciliation_difference": "FINN investigates a ledger, close or batch difference and proposes a correcting entry for human approval",
  "operations.day_closed": "SAGE writes the founder's daily briefing from the close metrics",
  "feedback.negative": "Open (or reuse) a service exception for negative delivery feedback",
};
const TIMER_PURPOSE: Record<string, string> = {
  processBatch: "Claim up to 20 due outbox events (lease, skip-locked) and run their subscribers",
  runScheduledProviderReconciliation: "Daily provider pull reconciliation after 06:00 Chicago (missing, duplicate, delayed, mismatched), retry then dead letter",
  processErasureTasks: "Finish approved erasures: identity-provider account and evidence bytes, re-checking holds; backoff, dead letter to a privacy intervention",
  record_worker_timers: "B103: records which background jobs worked or failed in this tick, so a failing one raises an intervention",
  replay_workflow_signals: "B104: replays workflow tracking that failed, in order per record",
  expire_offers: "Expire route offers past their deadline (emits offer.expired → RELAY)",
  generate_due_recurring_orders: "Generate the next local day's recurring orders as drafts (idempotent per schedule and date)",
  pipeline_sweep: "Advance time-based merchant pipeline stages (AT_RISK, INACTIVE, activation)",
  document_expiry_sweep: "WF22: captured 30/14/7/1-day document-expiry reminders, eligibility review at 7 days, automatic restriction at expiry",
  continuity_sweep: "WF24: unacknowledged handovers become unstaffed (intake restricted), absence windows and designations expire",
  deliverPending: "Deliver captured notifications through the configured channel (capture-only unless live mode is configured)",
  worker_heartbeat: "Record liveness and throughput for the intervention queue and /api/ready",
  evaluate_alerts: "Raise and clear operational alerts against thresholds",
  runRetention: "Evidence retention sweep (at most one per day; off by default)",
  prune_operational: "Bounded growth: prune finished outbox rows, closed rate windows, silent workers",
  submitTestPayouts: "B112: sends approved payouts to the payment provider's test mode (switch, off by default); same key on a repeat",
  sendOutbound: "B107/B108: sends queued emails and texts (two switches, off by default); retries emails, never repeats a text that may have gone",
  queue_alert_messages: "B108: queues each critical alert once for the on-call contact, and once more after an hour (switch, off by default)",
  replan_waiting_orders: "B110: asks for a new plan for orders that wait, every ten minutes (only while automatic dispatch is on)",
  expire_dispatch_holds: "Frees couriers and routes whose hold ran out",
  run_scheduled_day_close: "Closes the operating day at its scheduled time",
  setting: "Reads whether automatic dispatch is on before looking for work",
  auto_dispatch_check: "B110: asks whether an automatic offer is allowed now (hours, limits, open critical alert)",
  claim_replan_request: "Takes one waiting plan request, one worker at a time",
  complete_replan_request: "Records what the plan produced, or returns it for another try",
  runTestProviderComparison: "B119: once a day compares our test payments with the provider's own list; differences go to finance (only while a test-money switch is on)",
  sendWebhooks: "B122: sends each status change, signed and in order, to a merchant's own system (switch, off by default); eight tries, then it pauses and tells the merchant",
  late_risk_sweep: "B117: names orders that will miss their time, tells the merchant once, asks for a new plan (switch, off by default)",
  run_weekly_report: "B124: keeps last week's numbers on Monday morning; emails them only while the switch is on",
  refresh_interventions: "Recompute the founder intervention queue; escalate overdue items once",
};

async function main() {
  // ------------------------------------------------------------------ emitters per topic (database functions)
  const fns = await sql<{ fn: string; src: string }>(`select n.nspname || '.' || p.proname fn, p.prosrc src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname in ('public','app_private') and p.prosrc like '%emit(%'`);
  const emitters = new Map<string, Set<string>>();
  for (const f of fns) for (const m of f.src.matchAll(/emit\(\s*'([a-z_]+\.[a-z_.]+)'/g)) {
    if (!emitters.has(m[1]!)) emitters.set(m[1]!, new Set()); emitters.get(m[1]!)!.add(f.fn);
  }
  const dynamicEmit = fns.filter((f) => /emit\(\s*(?!')/.test(f.src.replace(/emit\(\s*'[^']*'/g, ""))).map((f) => f.fn);

  // ------------------------------------------------------------------ subscriptions
  const agentOf = (topic: string) => {
    const i = worker.indexOf(`async "${topic}"`); if (i < 0) return null;
    const body = worker.slice(i, worker.indexOf("\n  },", i) > 0 ? worker.indexOf("\n  },", i) : i + 800);
    const direct = body.match(/runGovernedAgent\(q, "([A-Z]+)"/)?.[1];
    if (direct) return direct;
    const viaHelper = body.match(/return (relay|guardian)\(/)?.[1];
    return viaHelper ? viaHelper.toUpperCase() : null;
  };
  const subs = Object.keys(handlers).sort().map((topic, k) => ({
    id: `AUT-E${String(k + 1).padStart(2, "0")}`, topic, purpose: PURPOSE[topic] ?? "(purpose not recorded)",
    emitted_by: [...(emitters.get(topic) ?? [])].sort(), agent: agentOf(topic),
    tests: testsFor(`"${topic}"`).concat(testsFor(`'${topic}'`)).filter((v, i, a) => a.indexOf(v) === i).sort(),
  }));
  const unsubscribed = [...emitters.keys()].filter((t) => !handlers[t] && !t.startsWith("order.")).sort().map((t) => ({
    topic: t, emitted_by: [...emitters.get(t)!].sort(), tests: testsFor(t).length }));

  // ------------------------------------------------------------------ timers (tick steps, in order)
  const tickSrc = worker.slice(worker.indexOf("export async function tick("), worker.indexOf("export async function runWorker("));
  const timerNames = [...tickSrc.matchAll(/(?:public|app_private)\.([a-z_]+)\(|\b(processBatch|deliverPending|runRetention|runScheduledProviderReconciliation|processErasureTasks|submitTestPayouts|sendOutbound|runTestProviderComparison|sendWebhooks)\b/g)]
    .map((m) => m[1] ?? m[2]!).filter((v, i, a) => a.indexOf(v) === i);
  const timers = timerNames.map((t, k) => ({ id: `AUT-T${String(k + 1).padStart(2, "0")}`, step: t, purpose: TIMER_PURPOSE[t] ?? "(purpose not recorded)",
    evaluating_only: new RegExp(`opts\\.evaluate[\\s\\S]{0,200}${t}`).test(tickSrc), tests: testsFor(t).sort() }));

  // ------------------------------------------------------------------ database triggers
  const trig = await sql<{ tg: string; tbl: string; fn: string; timing: string }>(`select t.tgname tg, c.relname tbl, pn.nspname || '.' || p.proname fn,
      case when t.tgtype & 2 = 2 then 'before' else 'after' end timing
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
    join pg_proc p on p.oid = t.tgfoid join pg_namespace pn on pn.oid = p.pronamespace
    where not t.tgisinternal and n.nspname = 'public' order by c.relname, t.tgname`);
  const triggers = trig.map((t, k) => ({ id: `AUT-D${String(k + 1).padStart(3, "0")}`, ...t,
    kind: /append_only|reject|immutable|guard|protect/.test(t.fn) ? "control" : /updated_at|touch/.test(t.fn) ? "bookkeeping" : /^app_private\.wf_/.test(t.fn) ? "workflow" : "automation",
    tests: testsFor(t.fn.split(".")[1]!).length }));

  // ------------------------------------------------------------------ agents
  const agents = await sql<{ code: string; name: string; triggers: string[]; enabled: boolean; capabilities: string[]; confidence_threshold: string; max_cost_cents: number }>(
    "select code, name, triggers, enabled, capabilities, confidence_threshold::text, max_cost_cents from public.agent_definitions order by code");

  // ------------------------------------------------------------------ workflows
  const steps = await sql<{ code: string; name: string; seq: number; step: string; automation: string; owner_role: string | null; note: string | null }>(
    `select d.code, d.name, s.seq, s.name step, s.automation, s.owner_role, s.note from public.workflow_definitions d
       join public.workflow_steps s on s.definition_code = d.code and s.definition_version = d.version where d.status = 'active' order by d.code, s.seq`);
  const classes = ["MANUAL", "ASSISTED", "PARTIALLY_AUTOMATED", "AUTOMATED_LOCAL", "AUTOMATED_SIMULATED_PROVIDER", "AUTOMATED_VERIFIED_STAGING", "BLOCKED_EXTERNAL", "NOT_IMPLEMENTED"];
  const wf = [...new Set(steps.map((s) => s.code))].map((code) => {
    const ss = steps.filter((s) => s.code === code);
    return { code, name: ss[0]!.name, counts: Object.fromEntries(classes.map((c) => [c, ss.filter((s) => s.automation === c).length])), steps: ss };
  });
  const totals = Object.fromEntries(classes.map((c) => [c, steps.filter((s) => s.automation === c).length]));

  writeFileSync("docs/execution/evidence/automation-inventory.json", JSON.stringify({ generated_by: "scripts/inventory/automation-inventory.ts",
    subscriptions: subs, unsubscribed_topics: unsubscribed, dynamic_emitters: dynamicEmit, timers, triggers, agents, workflows: wf, step_totals: totals }, null, 2) + "\n");

  // ------------------------------------------------------------------ markdown
  const L: string[] = [];
  const cell = (s: unknown) => String(s ?? "—").replace(/\|/g, "\\|");
  L.push("# Automation inventory (B56)", "",
    "Generated by `scripts/inventory/automation-inventory.ts` from a migrated database and the worker source; regenerate it, do not edit it. " +
    "Machine-readable copy: `docs/execution/evidence/automation-inventory.json`.", "",
    "## Common mechanics", "",
    "| Aspect | Event subscriptions (AUT-E) | Timers (AUT-T) | Database triggers (AUT-D) |", "|---|---|---|---|",
    "| Trigger | A row in `app_private.outbox` written by `app_private.emit` in the same transaction as the business change | Every worker tick (2 s idle loop); evaluating steps every 15th tick | The table operation itself |",
    "| Executor | Worker (`npm run worker`, service role), one subscriber per topic | Worker | PostgreSQL, inside the caller's transaction |",
    "| Permission | Service role; agents additionally pass `runGovernedAgent` (subscription list, capability deny-list, confidence, cost cap, kill switch) | Service role; each RPC re-checks its own guard | The calling user's RLS plus the security-definer function's own checks |",
    "| Retry | At-least-once: lease (`claimed_at`), exponential backoff, `max_attempts` 8, then `dead` | Next tick; every step is idempotent | None needed: atomic with the caller |",
    "| Failure handling | `dead` events open a `dead_letter` intervention (B68); retrying topics open a `retry` intervention | Errors are logged per step and do not stop the other steps; a stopped worker opens a `worker` intervention, detectable without the worker | The caller's statement fails and rolls back; nothing partial is kept |",
    "| Manual intervention | Founder requeues or resolves from `/app/hq` → Interventions | Restart the worker (RUNBOOKS 6.12, BUSINESS-CONTINUITY §3) | Per the function's error message |",
    "| Persistent result / audit | `outbox.result` note, `agent_runs`, notifications, the downstream rows | Heartbeats, alerts, interventions, the rows each RPC writes | The rows written; `audit_events` where the function audits |", "");
  L.push("## Event subscriptions", "", "| ID | Topic | Business purpose | Emitted by | Agent | Verified by |", "|---|---|---|---|---|---|");
  for (const s of subs) L.push(`| ${s.id} | \`${s.topic}\` | ${cell(s.purpose)} | ${s.emitted_by.length ? s.emitted_by.map((x) => `\`${x}\``).join(", ") : s.topic === "order.status_changed" ? "order status triggers (all `order.*` topics route here)" : "—"} | ${s.agent ?? "—"} | ${s.tests.length ? s.tests.join(", ") : "**unverified**"} |`);
  L.push("", `## Emitted topics without a subscriber (${unsubscribed.length})`, "",
    "These events are recorded, completed by the worker as \"no handler\" and kept as an audit trail; they drive workflow progress (WF steps of kind `event`) or the intervention queue, not a subscriber. They are listed so that nothing is mistaken for automation.", "",
    "| Topic | Emitted by | Referenced in tests |", "|---|---|---|");
  for (const u of unsubscribed) L.push(`| \`${u.topic}\` | ${u.emitted_by.map((x) => `\`${x}\``).join(", ")} | ${u.tests} |`);
  if (dynamicEmit.length) L.push("", `Functions emitting a computed topic (not resolvable statically): ${dynamicEmit.map((x) => `\`${x}\``).join(", ")}.`);
  L.push("", "## Timers (worker tick, in order)", "", "| ID | Step | Purpose | Runs | Verified by |", "|---|---|---|---|---|");
  for (const t of timers) L.push(`| ${t.id} | \`${t.step}\` | ${cell(t.purpose)} | ${t.evaluating_only ? "evaluating ticks" : "every tick"} | ${t.tests.length ? t.tests.join(", ") : "**unverified**"} |`);
  L.push("", "## Agents", "", "| Agent | Subscribed triggers | Enabled | Confidence threshold | Cost cap (¢) |", "|---|---|---|---|---|");
  for (const a of agents) L.push(`| ${a.code} (${a.name}) | ${a.triggers.map((x) => `\`${x}\``).join(", ")} | ${a.enabled ? "yes" : "**killed**"} | ${a.confidence_threshold} | ${a.max_cost_cents} |`);
  L.push("", `## Database triggers (${triggers.length})`, "", "| ID | Table | Trigger | Function | Timing | Kind | Test references |", "|---|---|---|---|---|---|---|");
  for (const t of triggers) L.push(`| ${t.id} | ${t.tbl} | ${t.tg} | \`${t.fn}\` | ${t.timing} | ${t.kind} | ${t.tests} |`);
  L.push("", "## Workflow classification", "", `Step totals across ${wf.length} workflows: ${classes.map((c) => `${c} ${totals[c]}`).join(" · ")}.`, "",
    `| Workflow | ${classes.map((c) => c.replace(/_/g, " ")).join(" | ")} |`, `|---|${classes.map(() => "---").join("|")}|`);
  for (const w of wf) L.push(`| ${w.code} ${w.name} | ${classes.map((c) => w.counts[c] || "").join(" | ")} |`);
  L.push("", "### Steps that are not automated locally", "", "| Workflow | Step | Class | Owner | Note |", "|---|---|---|---|---|");
  for (const s of steps.filter((x) => ["MANUAL", "BLOCKED_EXTERNAL", "NOT_IMPLEMENTED", "PARTIALLY_AUTOMATED"].includes(x.automation)))
    L.push(`| ${s.code} | ${cell(s.step)} | ${s.automation} | ${cell(s.owner_role)} | ${cell(s.note)} |`);
  L.push("", "No step is AUTOMATED_VERIFIED_STAGING: there is no hosted staging environment (BLK-001).", "");
  writeFileSync("docs/AUTOMATION-INVENTORY.md", L.join("\n"));
  console.log(JSON.stringify({ subscriptions: subs.length, unverified: subs.filter((s) => !s.tests.length).map((s) => s.topic), unsubscribed: unsubscribed.length,
    timers: timers.length, triggers: triggers.length, agents: agents.length, workflows: wf.length, totals }));
  await pool.end();
}
main().catch(async (e) => { console.error(e); await pool.end(); process.exit(1); });

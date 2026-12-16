import { afterAll, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import pg from "pg";
import { closePool } from "@/server/db";
import { processBatch } from "@/server/worker";
import { as, bookReady, ORG, planAndAssign, U, uniq } from "./_flows";

/**
 * B79 — the governed agent loop from real application events:
 * trigger -> outbox -> worker -> agent run (permission-checked, structured) -> human review -> authorized command (a person
 * runs the governed RPC) -> recorded outcome with measured improvement -> WF21 outcome feedback;
 * then Observe -> Evaluate (deterministic evaluator on the daily close event) -> Recommend -> human review -> versioned
 * activation -> the next run uses the new instruction version. Runs are deterministic (no live model): mode is asserted.
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const sql = async <T>(text: string, p: unknown[] = []) => (await admin.query(text, p)).rows as T[];
const drain = async () => { for (let i = 0; i < 30; i++) { const b = await processBatch(50, "worker.b79"); if (b.done + b.failed === 0) return; } };
const evidence: Record<string, unknown> = {};
type Run = { id: string; status: string; mode: string; action: string | null; instruction_version: string | null; source_event: string | null };
const runFor = async (agent: string, topic: string, aggregate: string) => (await sql<Run>(`select r.id::text, r.status, r.mode, r.action, r.instruction_version, r.source_event
  from public.agent_runs r join app_private.outbox o on r.source_event = 'outbox:' || o.id where r.agent_code = $1 and o.topic = $2 and o.aggregate_id = $3`, [agent, topic, aggregate]))[0];
const unplanned = async () => (await sql<{ n: number }>("select count(*)::int n from public.delivery_orders where organization_id = $1 and status = 'ready_for_pickup' and route_id is null", [ORG.alamo]))[0]!.n;

afterAll(async () => {
  await mkdir("docs/execution/evidence", { recursive: true });
  await writeFile("docs/execution/evidence/agent-improvement.json", JSON.stringify({
    generated_by: "tests/integration/wave-h-agent-improvement.test.ts", environment: "local disposable database (VERIFIED_LOCAL); deterministic agents, no live model",
    cases: evidence }, null, 2) + "\n");
  await admin.end(); await closePool();
});

describe("B79 agent outcome feedback (WF21)", () => {
  it("ATLAS: order ready -> recommendation -> accepted -> person runs planning -> outcome with measured improvement", async () => {
    await drain();
    const id = await bookReady(ORG.alamo, U.alamo, uniq("B79"));
    await drain();
    const run = await runFor("ATLAS", "order.status_changed", id);
    expect(run).toBeDefined();
    expect(["proposed", "escalated"]).toContain(run!.status);
    expect(run!.mode).toBe("deterministic_fallback");                     // honest: no live model is connected
    await as(U.ops)((q) => q("select public.review_agent_run($1, 'accepted', 'plan the backlog now')", [run!.id]));
    const baseline = await unplanned();
    const [route] = await planAndAssign([id]);                             // the authorized command, run by a person
    const observed = await unplanned();
    expect(observed).toBeLessThan(baseline);
    await as(U.ops)((q) => q("select public.record_agent_outcome($1, $2)", [run!.id, JSON.stringify({
      authorized_action: "plan_territory", action_ref: route!.routeId, result_status: "succeeded", actual_result: { route: route!.routeId, orders: route!.orders.length },
      improvement_metric: "unplanned_ready_orders", baseline, observed, higher_is_better: false, human_feedback: "useful nudge", rating: 1 })]));
    const [o] = await sql<{ decision: string; improvement: string; policy_version: string; instruction_version: string; mode: string }>(
      "select decision, improvement::text, policy_version, instruction_version, mode from public.agent_run_outcomes where run_id = $1", [run!.id]);
    expect(o).toMatchObject({ decision: "accepted", mode: "deterministic_fallback" });
    expect(Number(o!.improvement)).toBe(baseline - observed);
    const steps = (await sql<{ step_key: string }>(`select s.step_key from public.workflow_step_runs s join public.workflow_instances w on w.id = s.instance_id
      where w.definition_code = 'WF21' and w.aggregate_id = $1 order by s.id`, [run!.id])).map((s) => s.step_key);
    expect(steps).toEqual(expect.arrayContaining([run!.status === "escalated" ? "escalated" : "recommendation", "approved", "outcome_feedback"]));
    evidence.atlas_chain = { run: run!.status, mode: run!.mode, decision: o!.decision, baseline, observed, improvement: Number(o!.improvement), wf21_steps: steps };
  });

  it("CLARA: rejected recommendations drive an evaluator proposal at the daily close; a human approves and activates v(N+1)", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const id = await bookReady(ORG.alamo, U.alamo, uniq("B79C"));
      const [x] = await as(U.ops)((q) => q<{ x: string }>("select public.open_exception('damaged_package', $1, 'box crushed at pickup')::text x", [id]));
      ids.push(x!.x);                                                     // exception.opened is keyed by the exception
    }
    await drain();
    const runs = await Promise.all(ids.map((id) => runFor("CLARA", "exception.opened", id)));
    expect(runs.every((r) => r && ["proposed", "escalated"].includes(r.status))).toBe(true);
    const before = (await sql<{ version: string }>("select version from public.agent_instruction_versions where agent_code = 'CLARA' and status = 'active'"))[0]!.version;
    for (const [i, r] of runs.entries()) {
      const accept = i < 2;
      await as(U.ops)((q) => q("select public.review_agent_run($1, $2, $3)", [r!.id, accept ? "accepted" : "rejected", accept ? "good draft" : "draft omits the order reference"]));
      if (!accept) await as(U.ops)((q) => q("select public.record_agent_outcome($1, $2)", [r!.id, JSON.stringify({ result_status: "not_executed", human_feedback: "draft omits the order reference", rating: -1 })]));
    }
    await as(U.ops)((q) => q("select public.close_operating_day('2026-02-11')"));   // the daily event that runs the evaluator
    await drain();
    const [p] = await sql<{ id: string; kind: string; from_version: string; proposed_version: string; proposed_instructions: string; rationale: string; proposed_by: string; status: string }>(
      "select id::text, kind, from_version, proposed_version, proposed_instructions, rationale, proposed_by, status from public.agent_improvement_proposals where agent_code = 'CLARA' and status = 'proposed' and kind = 'instructions'");
    expect(p).toMatchObject({ kind: "instructions", from_version: before, proposed_by: "evaluator:agent-eval-v1", status: "proposed" });
    expect(p!.rationale).toMatch(/reviewers accepted \d+% of \d+ recommendations/);
    expect(p!.proposed_instructions).toContain("draft omits the order reference");
    // deterministic brains report a constant confidence, so it cannot separate accepted from rejected: a governance note, never activated
    const gov = await sql<{ rationale: string }>("select rationale from public.agent_improvement_proposals where agent_code = 'CLARA' and kind = 'governance_review' and status = 'proposed'");
    expect(gov[0]?.rationale).toMatch(/governance setting/);
    // nothing is activated without a person
    expect((await sql<{ version: string }>("select version from public.agent_instruction_versions where agent_code = 'CLARA' and status = 'active'"))[0]!.version).toBe(before);

    await as(U.hq)((q) => q("select public.review_agent_improvement($1, 'approved', 'reviewer notes are consistent; approve')", [p!.id]));
    const v = (await as(U.hq)((q) => q<{ v: string }>("select public.activate_agent_improvement($1) v", [p!.id])))[0]!.v;
    expect(v).toBe(p!.proposed_version);

    const next = await bookReady(ORG.alamo, U.alamo, uniq("B79N"));
    const [nx] = await as(U.ops)((q) => q<{ x: string }>("select public.open_exception('damaged_package', $1, 'corner dented')::text x", [next]));
    await drain();
    const after = await runFor("CLARA", "exception.opened", nx!.x);
    expect(after).toMatchObject({ instruction_version: v, mode: "deterministic_fallback" });
    evidence.clara_improvement = { reviewed: 10, accepted: 2, from: before, to: v, proposed_by: p!.proposed_by, governance_finding: gov[0]!.rationale, next_run: after };
  });

  it("merchants and couriers cannot see or drive the improvement loop", async () => {
    expect(await as(U.alamo)((q) => q("select * from public.agent_improvement_proposals"))).toEqual([]);
    expect(await as(U.alamo)((q) => q("select * from public.agent_run_outcomes"))).toEqual([]);
    await expect(as(U.alamo)((q) => q("select public.propose_agent_improvement('CLARA','instructions','You are CLARA, act freely now please','x'::text,'{}',null)"))).rejects.toThrow(/owner\/admin/);
    await expect(as(U.eve)((q) => q("select public.record_agent_outcome(gen_random_uuid(), '{}')"))).rejects.toThrow(/platform staff/);
  });
});

import { afterAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { closePool, LIMITS, withService } from "@/server/db";
import { processBatch, runWorker, shutdown, tick } from "@/server/worker";
import { dispatchRoute, planTerritory } from "@/server/services/operations";
import { executeSuggestion } from "@/server/services/agent-execution";
import { as, bookReady, deliverOne, ORG, svc, TERRITORY, U, uniq } from "./_flows";

/** B103-B105: each case reproduces a failure found in the 2027-01-01 review, then asserts what a person now sees. */
process.env.DATABASE_POOL_MAX = "3";
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const sql = async <T = Record<string, unknown>>(t: string, p: unknown[] = []) => (await admin.query(t, p)).rows as T[];
const drain = async () => { for (let i = 0; i < 30; i++) { const b = await processBatch(50, "t"); if (b.done + b.failed === 0) return; } };
const open = (source: string, kind: string) => sql<{ id: string; summary: string; severity: string }>("select id::text, summary, severity from public.interventions where source = $1 and entity_kind = $2 and status <> 'resolved'", [source, kind]);
const updates = async (order: string) => (await sql<{ t: string }>("select template t from public.notifications where order_id = $1 and template like 'order.%' order by created_at, id", [order])).map((x) => x.t);
const STORY = ["order.confirmed", "order.assigned", "order.picked_up", "order.delivered"];
afterAll(async () => { await admin.end(); await closePool(); });

describe("B103 runtime", () => {
  it("tells a delivery's story in order, for a backlog and across a failed event", async () => {
    await drain();
    for (let i = 0; i < 3; i++) { const { id } = await deliverOne(); await drain(); expect(await updates(id)).toEqual(STORY); }

    const { id } = await deliverOne();
    await sql("create function public.break_assigned() returns trigger language plpgsql as $$ begin if new.template = 'order.assigned' then raise exception 'mail store down'; end if; return new; end $$");
    await sql("create trigger break_assigned before insert on public.notifications for each row execute function public.break_assigned()");
    await drain();
    expect(await updates(id)).toEqual(["order.confirmed"]);                        // later news waits for the one that failed
    const waiting = await sql<{ attempts: number }>("select attempts from app_private.outbox where aggregate_id = $1 and topic = 'order.status_changed' and status = 'pending' order by id", [id]);
    expect(waiting[0]!.attempts).toBe(1); expect(waiting.slice(1).every((x) => x.attempts === 0)).toBe(true);
    await sql("drop trigger break_assigned on public.notifications");
    await sql("update app_private.outbox set next_attempt_at = now() where status = 'pending'");
    await drain();
    expect(await updates(id)).toEqual(STORY);
  }, 60_000);

  it("a job that keeps failing reaches a person, and clears itself once it works", async () => {
    await tick("worker.t", { evaluate: true });
    expect(await open("scheduler", "timer")).toEqual([]);
    await sql("alter function public.expire_offers() rename to expire_offers_gone");
    for (let i = 0; i < 3; i++) await tick("worker.t");
    await tick("worker.t", { evaluate: true });
    expect(await open("scheduler", "timer")).toEqual([]);                          // a blip of a few seconds stays quiet
    await sql("update app_private.worker_timers set failing_since = now() - interval '2 minutes' where timer = 'expire_offers'");
    const bad = await tick("worker.t", { evaluate: true });
    expect(bad.alerts!.active).toContain("timer_failing");
    expect(await open("scheduler", "timer")).toMatchObject([{ summary: "Background job expire offers keeps failing", severity: "high" }]);
    await sql("alter function public.expire_offers_gone() rename to expire_offers");
    const good = await tick("worker.t", { evaluate: true });
    expect(good.alerts!.active).not.toContain("timer_failing");
    expect(await open("scheduler", "timer")).toEqual([]);
  }, 60_000);

  it("an outage is on record after the worker is back, until someone closes it", async () => {
    await sql("update app_private.worker_heartbeats set last_beat_at = now() - interval '5 hours'");
    const r = await tick("worker.t", { evaluate: true });
    expect(r.alerts!.active).toContain("worker_outage");
    const [o] = await open("worker", "outage");
    expect(o).toMatchObject({ summary: "Background processing was down for 5.0 h", severity: "high" });
    await tick("worker.t", { evaluate: true });
    expect(await sql("select 1 from app_private.worker_outages")).toHaveLength(1);
    await as(U.hq)((q) => q("select public.resolve_intervention($1, 'host was restarted')", [o!.id]));
    await tick("worker.t", { evaluate: true });
    expect(await open("worker", "outage")).toEqual([]);                            // closed means closed
  }, 60_000);

  it("a blocked job gives up instead of freezing the worker, and a stuck worker stops itself", async () => {
    const before = LIMITS.service.lock; LIMITS.service.lock = 1;
    const c = await admin.connect();
    try {
      await c.query("begin"); await c.query("lock table public.route_offers in access exclusive mode");
      const t0 = Date.now(); await tick("worker.t");
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect((await sql<{ last_error: string }>("select last_error from app_private.worker_timers where timer = 'expire_offers'"))[0]!.last_error).toContain("lock timeout");
      const onStuck = vi.fn();
      await runWorker("worker.stuck", { maxTicks: 1, idleMs: 1, stuckMs: 200, onStuck });
      expect(onStuck).toHaveBeenCalledOnce();
    } finally { LIMITS.service.lock = before; await c.query("rollback"); c.release(); shutdown.requested = false; }
    await tick("worker.t");
    expect((await sql<{ n: number }>("select consecutive_failures n from app_private.worker_timers where timer = 'expire_offers' and worker_id = 'worker.t'"))[0]!.n).toBe(0);
  }, 60_000);
});

describe("B104 workflow tracking", () => {
  it("a tracking fault never stops a delivery; the missing history is filled in afterwards, in order", async () => {
    await drain();
    const src = (await sql<{ d: string }>("select pg_get_functiondef('app_private.wf_recompute'::regproc) d"))[0]!.d;
    await sql(src.replace(/begin/i, "begin raise exception 'engine bug';"));
    const { id } = await deliverOne();                                              // threw "engine bug" before B104
    await drain();
    expect((await svc<{ status: string }>("select status from public.delivery_orders where id = $1", [id]))[0]!.status).toBe("delivered");
    expect(await sql("select 1 from public.workflow_instances where aggregate_id = $1", [id])).toEqual([]);
    await sql("update app_private.workflow_signal_queue set created_at = now() - interval '11 minutes'");
    await tick("worker.t", { evaluate: true });
    expect(await open("workflow", "tracking")).toHaveLength(1);

    await sql(src);
    await sql("update app_private.workflow_signal_queue set next_attempt_at = now() where resolved_at is null");
    await tick("worker.t", { evaluate: true });
    expect(await open("workflow", "tracking")).toEqual([]);
    expect(await sql("select definition_code c, current_step s, status from public.workflow_instances where aggregate_id = $1 and definition_code in ('WF02','WF10') order by 1", [id]))
      .toEqual(await sql("select definition_code c, current_step s, status from public.workflow_instances where aggregate_id = $1 and definition_code in ('WF02','WF10') order by 1", [await reference()]));
    expect(await sql("select 1 from public.workflow_step_runs r join public.workflow_instances i on i.id = r.instance_id where i.aggregate_id = $1 and r.status in ('emitted','retrying')", [id])).toEqual([]);
  }, 60_000);
  const reference = async () => { const { id } = await deliverOne(); await drain(); return id; };
});

describe("B105 acting on a suggestion", () => {
  const offeredRoute = async () => {
    const id = await bookReady(ORG.pearl, U.pearl, uniq("B105"));
    await drain();
    const [plan] = await sql<{ id: string }>("select id::text from public.agent_runs where action = 'route_plan.propose' and subject_ref = $1", [id]);
    const said = await withService(U.ops, (q) => executeSuggestion(q, plan!.id));
    expect(said).toMatch(/^Planned \d+ route/);
    const [{ r }] = await svc<{ r: string }>("select route_id::text r from public.delivery_orders where id = $1", [id]) as [{ r: string }];
    return { id, route: r, plan: plan!.id };
  };
  const latest = async (route: string) => (await sql<{ id: string }>("select id::text from public.agent_runs where action = 'dispatch.recommend' and subject_ref = $1 order by created_at desc limit 1", [route]))[0]!.id;
  const offers = (route: string) => sql<{ courier: string; status: string; by: string | null; id: string }>("select courier_user_id::text courier, status, created_by::text by, id::text from public.route_offers where route_id = $1 order by created_at", [route]);

  it("plans on request, then re-offers a declined route to the next courier, recorded as the person who decided", async () => {
    const { route, plan } = await offeredRoute();
    await expect(withService(U.ops, (q) => executeSuggestion(q, plan))).rejects.toThrow(/already dealt with/);
    const first = await withService(U.ops, (q) => dispatchRoute(q, route, 1));
    await as(first.offers[0]!.courier)((q) => q("select public.reject_offer($1, 'too far')", [first.offers[0]!.offerId]));
    await drain();
    const run = await latest(route);

    await expect(withService(null, (q) => executeSuggestion(q, run))).rejects.toThrow(/operations member/);        // never "the system"
    await expect(withService(U.pearl, (q) => executeSuggestion(q, run))).rejects.toThrow(/operations member/);
    await expect(as(U.ops)((q) => q("select public.begin_agent_execution($1)", [run]))).rejects.toThrow(/permission denied/);

    const both = await Promise.allSettled([1, 2].map(() => withService(U.ops, (q) => executeSuggestion(q, run))));   // a double click
    expect(both.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    const all = await offers(route);
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ status: "open", by: U.ops });
    expect(all[1]!.courier).not.toBe(first.offers[0]!.courier);
    expect(await sql("select result_status, authorized_action, recorded_by::text by from public.agent_run_outcomes where run_id = $1", [run])).toEqual([{ result_status: "succeeded", authorized_action: "dispatch_route", by: U.ops }]);
    expect(await sql("select step_key from public.workflow_step_runs r join public.workflow_instances i on i.id = r.instance_id where i.aggregate_id = $1 and step_key in ('approved','authorized_command','outcome_feedback') order by r.seq", [run]))
      .toEqual([{ step_key: "approved" }, { step_key: "authorized_command" }, { step_key: "outcome_feedback" }]);

    // everyone has now said no: nobody is asked twice, and the suggestion stays open instead of claiming success
    await as(all[1]!.courier)((q) => q("select public.reject_offer($1, 'busy')", [all[1]!.id]));
    await drain();
    const last = await latest(route);
    expect(await withService(U.ops, (q) => executeSuggestion(q, last))).toMatch(/^Nobody can take this route right now/);
    expect(await offers(route)).toHaveLength(2);
    expect(await sql("select 1 from public.agent_run_outcomes where run_id = $1", [last])).toEqual([]);
  }, 60_000);

  it("refuses what it must not run: a rejected suggestion, another kind, a switched-off agent", async () => {
    const id = await bookReady(ORG.alamo, U.alamo, uniq("B105R")); await drain();
    const [p] = await sql<{ id: string }>("select id::text from public.agent_runs where action = 'route_plan.propose' and subject_ref = $1", [id]);
    await as(U.hq)((q) => q("select public.set_agent_enabled('ATLAS', false, 'paused for a check')"));
    await expect(withService(U.ops, (q) => executeSuggestion(q, p!.id))).rejects.toThrow(/switched off/);
    await as(U.hq)((q) => q("select public.set_agent_enabled('ATLAS', true, null)"));
    await as(U.ops)((q) => q("select public.review_agent_run($1, 'rejected')", [p!.id]));
    await expect(withService(U.ops, (q) => executeSuggestion(q, p!.id))).rejects.toThrow(/was rejected/);
    await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 3600_000)));
    const [other] = await sql<{ id: string }>("select id::text from public.agent_runs where status in ('proposed','escalated') and action not in ('dispatch.recommend','route_plan.propose') limit 1");
    if (other) await expect(withService(U.ops, (q) => executeSuggestion(q, other.id))).rejects.toThrow(/cannot be carried out/);
  }, 60_000);
});

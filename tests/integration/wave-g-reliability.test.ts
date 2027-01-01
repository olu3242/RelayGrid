import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import pg from "pg";
import { closePool, withService } from "@/server/db";
import { claimEvents, processBatch, tick } from "@/server/worker";
import { as, bookReady, deliverOne, ORG, U, uniq } from "./_flows";

/**
 * B68 — failure injection against a disposable local database. Every failure must end observable (an intervention),
 * recovered (the work completes) or explicitly escalated. Evidence: docs/execution/evidence/reliability-failures.json.
 * app_private is not readable by service_role (by design): setup and assertions use the local superuser connection.
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const sql = async <T>(text: string, p: unknown[] = []) => (await admin.query(text, p)).rows as T[];
const refresh = () => as(U.hq)((q) => q<{ r: { opened: number; auto_resolved: number; escalated: number } }>("select public.refresh_interventions() r")).then((x) => x[0]!.r);
const active = (source: string, entity?: string) => sql<{ id: string; severity: string; status: string; recovery_action: string; owner_role: string }>(
  "select id, severity, status, recovery_action, owner_role from public.interventions where source = $1 and ($2::text is null or entity_id = $2) and status <> 'resolved'",
  [source, entity ?? null]);
const outbox = (agg: string) => sql<{ status: string; attempts: number; last_error: string | null }>("select status, attempts, last_error from app_private.outbox where aggregate_id = $1", [agg]);
const park = () => sql("update app_private.outbox set next_attempt_at = next_attempt_at + interval '100 years' where status = 'pending' and topic not like 'b68.%'");
const unpark = () => sql("update app_private.outbox set next_attempt_at = next_attempt_at - interval '100 years' where status = 'pending' and next_attempt_at > now() + interval '50 years'");
// prerequisite only: a BEFORE trigger touches updated_at, so "time has passed" is set with triggers off for this statement
const backdate = async (text: string, p: unknown[]) => {
  const c = await admin.connect();
  try { await c.query("set session_replication_role = replica"); await c.query(text, p); } finally { await c.query("set session_replication_role = origin"); c.release(); }
};
const evidence: Record<string, unknown> = {};

beforeAll(async () => { await sql("delete from app_private.worker_heartbeats"); });
afterAll(async () => {
  await mkdir("docs/execution/evidence", { recursive: true });
  await writeFile("docs/execution/evidence/reliability-failures.json", JSON.stringify({
    generated_by: "tests/integration/wave-g-reliability.test.ts", environment: "local disposable database (not hosted capacity)", cases: evidence }, null, 2) + "\n");
  await admin.end(); await closePool();
});

describe("B68 failure injection", () => {
  it("worker interruption is detected without the worker; a restart clears it", async () => {
    const r1 = await refresh();
    expect(r1.opened).toBeGreaterThanOrEqual(1);
    const [w] = await active("worker");
    expect(w).toMatchObject({ severity: "critical", owner_role: "admin" });
    await tick("worker.b68", { evaluate: true });                          // restart: one tick sends the heartbeat and refreshes
    expect(await active("worker")).toEqual([]);
    const hist = await sql<{ action: string }>("select action from public.intervention_events where intervention_id = $1 order by id", [w!.id]);
    expect(hist.map((h) => h.action)).toEqual(["opened", "auto_resolved"]);
    evidence.worker_interruption = { detected_by: "staff refresh (no worker running)", severity: "critical", cleared_by: "restart tick", history: hist.map((h) => h.action) };
  });

  it("a worker that dies mid-event loses nothing: the lease expires and another worker completes it", async () => {
    await park();
    await sql("select app_private.emit('b68.crash', null, 'crash-1', '{}')");
    const held = await claimEvents(10, "worker.b68-dead");
    expect(held.map((e) => e.aggregate_id)).toEqual(["crash-1"]);           // claimed, then the process "dies" (never finishes)
    expect((await processBatch(10, "worker.b68-live")).done).toBe(0);          // lease still valid: not stolen
    await sql("update app_private.outbox set claimed_at = now() - interval '10 minutes' where aggregate_id = 'crash-1'");   // time passes
    const r = await processBatch(10, "worker.b68-live");
    expect(r.done).toBe(1);
    const [row] = await outbox("crash-1");
    expect(row).toMatchObject({ status: "done", attempts: 2 });                 // the lost attempt is counted, not hidden
    await unpark();
    evidence.worker_crash = { reclaimed_after_lease: true, final_status: row!.status, attempts: row!.attempts };
  });

  it("a delayed job waits for its time and then runs; a backlog becomes an intervention", async () => {
    await park();
    await sql("select app_private.emit('b68.delayed', null, 'delay-1', '{}')");
    await sql("update app_private.outbox set next_attempt_at = now() + interval '1 hour' where aggregate_id = 'delay-1'");
    await processBatch(10, "worker.b68");
    expect((await outbox("delay-1"))[0]!.status).toBe("pending");
    await sql("update app_private.outbox set next_attempt_at = now(), created_at = now() - interval '20 minutes' where aggregate_id = 'delay-1'");
    await refresh();
    expect((await active("outbox", "backlog")).length).toBe(1);
    await processBatch(10, "worker.b68");
    expect((await outbox("delay-1"))[0]!.status).toBe("done");
    await refresh();
    expect(await active("outbox", "backlog")).toEqual([]);
    await unpark();
    evidence.delayed_job = { held_until_due: true, backlog_item: "opened then auto-resolved" };
  });

  it("two workers running at once process each event exactly once", async () => {
    await park();
    for (let i = 0; i < 30; i++) await sql("select app_private.emit('b68.dup', null, $1, '{}')", [`dup-${i}`]);
    const [a, b] = await Promise.all([processBatch(20, "worker.b68-a"), processBatch(20, "worker.b68-b")]);
    const [c] = await Promise.all([processBatch(20, "worker.b68-a")]);
    expect(a.done + b.done + c.done).toBe(30);
    const rows = await sql<{ n: number; once: number }>("select count(*)::int n, count(*) filter (where attempts = 1 and status = 'done')::int once from app_private.outbox where topic = 'b68.dup'");
    expect(rows[0]).toEqual({ n: 30, once: 30 });
    await unpark();
    evidence.duplicate_workers = { events: 30, processed_once: 30, split: [a.done, b.done, c.done] };
  });

  it("database interruption: connections are killed mid-run; the next tick recovers and nothing is lost", async () => {
    await park();
    await sql("select app_private.emit('b68.dbdown', null, 'db-1', '{}')");
    // the app's own pooled connections (several, held concurrently), then killed as a database restart would
    const pids = await Promise.all([1, 2, 3].map(() => withService(null, (q) => q<{ pid: number }>("select pg_backend_pid() pid, pg_sleep(0.05)")).then((x) => x[0]!.pid)));
    const killed = await sql<{ n: number }>("select count(*) filter (where pg_terminate_backend(p))::int n from unnest($1::int[]) p", [[...new Set(pids)]]);
    expect(killed[0]!.n).toBeGreaterThanOrEqual(1);
    const first = await tick("worker.b68-db").then(() => "ok", (e: Error) => `failed: ${e.message.slice(0, 60)}`);
    await tick("worker.b68-db");
    const [row] = await outbox("db-1");
    expect(row!.status).toBe("done");
    await unpark();
    evidence.database_interruption = { connections_killed: killed[0]!.n, first_tick: first, event_after_recovery: row!.status };
  });

  it("a failed notification intent retries, dead-letters into the queue, and is recovered by an authorized requeue", async () => {
    await park();
    const order = await bookReady(ORG.alamo, U.alamo, uniq("B68-N"));
    for (let i = 0; i < 5; i++) await processBatch(50, "worker.b68");   // B103: an event waits for earlier unfinished ones of its order
    await sql("update app_private.settings set value = '\"live\"' where key = 'notifications_mode'");           // misconfiguration
    await sql("select app_private.emit('order.status_changed', $1, $2, '{\"to_status\":\"confirmed\"}')", [ORG.alamo, order]);
    const ev = (await sql<{ id: string }>("select id::text from app_private.outbox where topic = 'order.status_changed' and aggregate_id = $1 order by id desc limit 1", [order]))[0]!.id;
    await sql("update app_private.outbox set max_attempts = 2 where id = $1", [ev]);
    const ev1 = async () => (await sql<{ status: string; attempts: number; last_error: string }>("select status, attempts, last_error from app_private.outbox where id = $1", [ev]))[0]!;
    await processBatch(10, "worker.b68");
    expect(await ev1()).toMatchObject({ status: "pending", attempts: 1 });
    expect((await ev1()).last_error).toMatch(/capture mode/);
    await sql("update app_private.outbox set next_attempt_at = now() where id = $1", [ev]);                       // backoff elapses
    await processBatch(10, "worker.b68");
    expect(await ev1()).toMatchObject({ status: "dead", attempts: 2 });
    await refresh();
    const [iv] = await active("dead_letter", ev);
    expect(iv).toMatchObject({ severity: "high", recovery_action: "requeue_dead_letter" });
    await sql("update app_private.settings set value = '\"capture\"' where key = 'notifications_mode'");          // cause fixed
    await expect(as(U.ops)((q) => q("select public.requeue_dead_letter($1, 'config fixed')", [ev]))).rejects.toThrow(/owner or admin/);
    await as(U.hq)((q) => q("select public.requeue_dead_letter($1, 'notifications_mode restored to capture')", [ev]));
    await processBatch(10, "worker.b68");
    expect((await ev1()).status).toBe("done");
    expect((await sql("select 1 from public.notifications where order_id = $1 and dedupe_key = $2", [order, `outbox:${ev}:in_app`])).length).toBe(1);
    await refresh();
    expect(await active("dead_letter", ev)).toEqual([]);
    await unpark();
    evidence.failed_notification = { retried: 2, dead_lettered: true, intervention: "dead_letter/high", recovered_by: "owner requeue", notification_captured: true };
  });

  it("an unprocessed settlement is queued for finance and clears when settled", async () => {
    const { id } = await deliverOne(ORG.alamo, U.alamo, uniq("B68-S"));
    await backdate("update public.delivery_orders set updated_at = now() - interval '25 hours' where id = $1", [id]);   // time passes
    await refresh();
    const [iv] = await active("settlement", id);
    expect(iv).toMatchObject({ owner_role: "finance", recovery_action: "settle_order" });
    await as(U.fin)((q) => q("select public.settle_order($1)", [id]));
    await refresh();
    expect(await active("settlement", id)).toEqual([]);
    evidence.unprocessed_settlement = { queued_after_hours: 24, recovered_by: "settle_order (finance)" };
  });

  it("an offline sync conflict is now recorded server-side and reviewed by operations", async () => {
    const { id, route } = await deliverOne(ORG.alamo, U.alamo, uniq("B68-C"));
    const out = (await as(route.courier)((q) => q<{ r: string }>("select public.apply_offline_transition($1, 'picked_up', 'in_transit', $2, now()) r", [id, uniq("cevt").replace(/[^A-Za-z0-9_-]/g, "_")])))[0]!.r;
    expect(out).toMatch(/^conflict:/);
    await refresh();
    const [iv] = await active("sync_conflict", id);
    expect(iv).toMatchObject({ recovery_action: "review_sync_conflicts" });
    await as(U.ops)((q) => q("select public.review_sync_conflicts($1, 'custody confirmed by phone')", [id]));
    await refresh();
    expect(await active("sync_conflict", id)).toEqual([]);
    evidence.sync_conflict = { outcome: out, recorded: true, reviewed_by: "dispatcher" };
  });

  it("the queue is the founder's view: ordered by severity and deadline, with every required field", async () => {
    await sql("delete from app_private.worker_heartbeats");
    await refresh();
    const q = await as(U.hq)((x) => x<Record<string, unknown>>("select * from public.intervention_queue order by severity_rank, due_at"));
    expect(q.length).toBeGreaterThan(0);
    for (const k of ["severity", "business_impact", "entity_kind", "entity_id", "owner_role", "recommended_response", "due_at", "recovery_action"]) {
      expect(q.every((r) => r[k] !== null && r[k] !== "")).toBe(true);
    }
    expect(q[0]!.severity).toBe("critical");
    evidence.queue = { items: q.length, first: { source: q[0]!.source, severity: q[0]!.severity } };
  });
});

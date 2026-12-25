import { afterAll, describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import pg from "pg";
import { closePool, withAnon } from "@/server/db";
import { claimEvents, handleClaimed, processBatch } from "@/server/worker";
import { as, deliverOne, U } from "./_flows";

/**
 * B78 (L21) runtime fencing against a disposable local database. Work starts at the real entry point (tracking-link
 * feedback -> feedback.negative), the real worker handler opens the exception, and assertions read the effects back.
 * The superuser connection only parks unrelated events, backdates a lease ("time passes") and holds a row lock to make the
 * handler run long; it never writes a downstream result.
 */
process.env.DATABASE_POOL_MAX = "3";   // two workers share this one process here, so CI's single-connection run does not apply
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const sql = async <T>(text: string, p: unknown[] = []) => (await admin.query(text, p)).rows as T[];
const evidence: Record<string, unknown> = {};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function negativeFeedback() {
  const { id } = await deliverOne();
  const token = (await as(U.alamo)((q) => q<{ t: string }>("select public.create_tracking_link($1) t", [id])))[0]!.t;
  await withAnon((q) => q("select public.submit_delivery_feedback($1, 1, 'late')", [token]));
  // isolate: only this order's feedback event is claimable during the case
  await sql("update app_private.outbox set next_attempt_at = next_attempt_at + interval '100 years' where status = 'pending' and not (topic = 'feedback.negative' and aggregate_id = $1)", [id]);
  return id;
}
const unpark = () => sql("update app_private.outbox set next_attempt_at = next_attempt_at - interval '100 years' where status = 'pending' and next_attempt_at > now() + interval '50 years'");
const row = async (order: string) => (await sql<{ id: string; status: string; attempts: number; lease_epoch: string; claimed_by: string | null }>(
  "select id::text, status, attempts, lease_epoch::text, claimed_by from app_private.outbox where topic = 'feedback.negative' and aggregate_id = $1", [order]))[0]!;
const exceptions = async (order: string) => (await sql<{ n: number }>("select count(*)::int n from public.exceptions where order_id = $1 and kind = 'late_delivery'", [order]))[0]!.n;
const recovery = (outboxId: string) => sql<{ kind: string; worker: string | null; lease_epoch: string }>(
  "select kind, worker, lease_epoch::text from app_private.runtime_recovery_log where outbox_id = $1 order by id", [outboxId]);

afterAll(async () => {
  await unpark();
  await mkdir("docs/execution/evidence", { recursive: true });
  await writeFile("docs/execution/evidence/runtime-fencing.json", JSON.stringify({
    generated_by: "tests/integration/wave-h-runtime.test.ts", environment: "local disposable database (VERIFIED_LOCAL)", cases: evidence }, null, 2) + "\n");
  await admin.end(); await closePool();
});

describe("B78 runtime fencing (L21)", () => {
  it("a handler that runs past the 300 s lease is not reclaimed or duplicated; it completes once", async () => {
    const order = await negativeFeedback();
    const held = await claimEvents(10, "worker.A");
    expect(held.map((e) => e.aggregate_id)).toEqual([order]);
    // the lease is already "older than 300 s" when A starts, and A's handler will block on the order row
    await sql("update app_private.outbox set claimed_at = now() - interval '10 minutes' where topic = 'feedback.negative' and aggregate_id = $1", [order]);
    const blocker = await admin.connect();
    await blocker.query("begin");
    await blocker.query("select 1 from public.delivery_orders where id = $1 for update", [order]);
    let settled = false;
    const a = handleClaimed(held, "worker.A").finally(() => { settled = true; });
    await sleep(600);
    expect(settled).toBe(false);                                            // A is mid-handler, holding the fenced row lock
    const b = await processBatch(10, "worker.B");                           // B reclaims stale leases, but A's is locked
    expect(b).toMatchObject({ done: 0, fenced: 0 });
    await blocker.query("commit"); blocker.release();
    expect(await a).toMatchObject({ done: 1, failed: 0, fenced: 0 });
    const r = await row(order);
    expect(r).toMatchObject({ status: "done", attempts: 1, lease_epoch: "1" });
    expect(await exceptions(order)).toBe(1);
    expect(await recovery(r.id)).toEqual([]);                               // no reclaim happened
    evidence.long_running_handler = { lease_age_at_reclaim_s: 600, reclaimed: false, worker_b_done: b.done, effects: 1, final: r };
  });

  it("a worker whose lease was taken over before it started is fenced: one effect, both attempts recorded", async () => {
    const order = await negativeFeedback();
    const stale = await claimEvents(10, "worker.A");                       // A claims, then stalls (GC pause, partition)
    await sql("update app_private.outbox set claimed_at = now() - interval '10 minutes' where topic = 'feedback.negative' and aggregate_id = $1", [order]);
    const b = await processBatch(10, "worker.B");                           // B reclaims (epoch 2) and runs it
    expect(b).toMatchObject({ done: 1, fenced: 0 });
    const a = await handleClaimed(stale, "worker.A");                       // A resumes with epoch 1
    expect(a).toMatchObject({ done: 0, failed: 0, fenced: 1 });
    const r = await row(order);
    expect(r).toMatchObject({ status: "done", attempts: 2, lease_epoch: "2" });
    expect(await exceptions(order)).toBe(1);
    const log = await recovery(r.id);
    expect(log.map((l) => l.kind)).toEqual(["lease_expired", "fenced"]);
    expect(log[1]).toMatchObject({ worker: "worker.A", lease_epoch: "1" });
    evidence.stale_worker = { worker_a: a, worker_b: b, effects: 1, recovery: log };
  });

  it("a worker killed mid-handler commits nothing; the retry produces the single effect", async () => {
    const order = await negativeFeedback();
    const held = await claimEvents(10, "worker.A");
    const blocker = await admin.connect();
    await blocker.query("begin");
    await blocker.query("select 1 from public.delivery_orders where id = $1 for update", [order]);
    const a = handleClaimed(held, "worker.A");
    await sleep(600);
    const [victim] = await sql<{ pid: number }>("select pid from pg_stat_activity where wait_event_type = 'Lock' and pid <> pg_backend_pid() and backend_type = 'client backend' order by query_start limit 1");
    expect(victim).toBeDefined();
    await sql("select pg_terminate_backend($1)", [victim!.pid]);            // the worker's connection dies mid-transaction
    expect(await a).toMatchObject({ done: 0, failed: 1 });
    await blocker.query("commit"); blocker.release();
    expect(await exceptions(order)).toBe(0);                                // nothing from the interrupted run committed
    const mid = await row(order);
    expect(mid).toMatchObject({ status: "pending", attempts: 1 });
    await sql("update app_private.outbox set next_attempt_at = now() where id = $1", [mid.id]);   // backoff elapses
    expect(await processBatch(10, "worker.B")).toMatchObject({ done: 1 });
    expect(await exceptions(order)).toBe(1);
    expect(await row(order)).toMatchObject({ status: "done", attempts: 2, lease_epoch: "2" });
    evidence.killed_mid_handler = { first_attempt: "terminated, rolled back", retry: "completed", effects: 1 };
  });

  it("redelivering every completed event of a delivered order duplicates no notification, agent run, exception or workflow step", async () => {
    await unpark();
    const order = await negativeFeedback();
    await unpark();
    for (let i = 0; i < 30; i++) { const r = await processBatch(50, "worker.drain"); if (r.done + r.failed === 0) break; }
    const counts = async () => (await sql<Record<string, number>>(`select
      (select count(*)::int from public.notifications where order_id = $1::uuid) notifications,
      (select count(*)::int from public.exceptions where order_id = $1::uuid) exceptions,
      (select count(*)::int from public.agent_runs where source_event in (select 'outbox:' || id from app_private.outbox where aggregate_id = $1::text)) agent_runs,
      (select count(*)::int from public.workflow_step_runs s join public.workflow_instances w on w.id = s.instance_id where w.aggregate_id = $1::text) step_runs,
      (select count(*)::int from app_private.outbox where aggregate_id = $1::text) events`, [order]))[0]!;
    const before = await counts();
    expect(before.notifications).toBeGreaterThan(0);
    expect(before.exceptions).toBe(1);
    const redelivered = (await sql<{ n: number }>("with u as (update app_private.outbox set status = 'pending', next_attempt_at = now() where aggregate_id = $1 and status = 'done' returning 1) select count(*)::int n from u", [order]))[0]!.n;
    expect(redelivered).toBeGreaterThan(3);
    for (let i = 0; i < 30; i++) { const r = await processBatch(50, "worker.redeliver"); if (r.done + r.failed === 0) break; }
    const after = await counts();
    expect(after).toEqual(before);
    evidence.duplicate_delivery = { order_events_redelivered: redelivered, before, after };
  });

  it("platform operations see queue depth, in-flight leases, retries and recovery history", async () => {
    const s = (await as(U.ops)((q) => q<{ s: Record<string, unknown> }>("select public.runtime_status() s")))[0]!.s;
    expect(s).toHaveProperty("lease_seconds", 300);
    expect(Array.isArray(s.recovery) && (s.recovery as unknown[]).length).toBeTruthy();
    expect(s).toHaveProperty("dead.next_action");
    await expect(as(U.alamo)((q) => q("select public.runtime_status()"))).rejects.toThrow(/platform operations only/);
    evidence.observability = { keys: Object.keys(s).sort() };
  });
});

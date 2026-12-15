/**
 * B68 reproducible local load and soak test. Run: scripts/with-db.sh npx tsx scripts/load/load-test.ts
 * Disposable local PostgreSQL + synthetic seed only. Figures describe THIS machine and a single local database: they are
 * not hosted capacity. Percentiles are reported only where the sample supports them (p95 needs >= 20, p99 >= 100).
 * Writes docs/execution/evidence/load-local.json.  Env: LOAD_BOOKINGS (200), LOAD_CONCURRENCY (20), LOAD_WAVES (8),
 * LOAD_EVENTS (2000), LOAD_SOAK_SECONDS (60), LOAD_SOAK_EVENTS_PER_S (100).
 */
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import pg from "pg";
import { closePool, withService } from "@/server/db";
import { processBatch, tick } from "@/server/worker";
import { as, bookReady, ORG, svc, TERRITORY, U, uniq } from "../../tests/integration/_flows";
import { dispatchRoute, planTerritory } from "@/server/services/operations";

const N = (k: string, d: number) => Number(process.env[k] ?? d);
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const now = () => performance.now();
async function timed<T>(xs: number[], fn: () => Promise<T>) { const t = now(); const r = await fn(); xs.push(now() - t); return r; }
function stats(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b); const at = (p: number) => +s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]!.toFixed(1);
  return { n: s.length, p50: s.length ? at(0.5) : null, p95: s.length >= 20 ? at(0.95) : "insufficient sample", p99: s.length >= 100 ? at(0.99) : "insufficient sample",
           max: s.length ? +s[s.length - 1]!.toFixed(1) : null };
}
async function pool<T>(n: number, c: number, fn: (i: number) => Promise<T>) {
  let i = 0; const out: T[] = [];
  await Promise.all(Array.from({ length: c }, async () => { while (i < n) { const k = i++; out[k] = await fn(k); } }));
  return out;
}
const payload = (ref: string, org: string) => ({ pickup_address: `${ref} pickup, San Antonio, TX`, pickup_postal_code: "78210",
  pickup_lat: org === ORG.alamo ? 29.4252 : 29.4430, pickup_lng: org === ORG.alamo ? -98.4946 : -98.4790, dropoff_address: `${ref} dropoff, San Antonio, TX`,
  dropoff_postal_code: "78209", dropoff_lat: 29.465, dropoff_lng: -98.46, recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0100",
  package_count: 1, weight_grams: 1500, merchant_reference: ref });

async function main() {
  const out: Record<string, unknown> = {};
  const t0 = Date.now();

  // 1. concurrent bookings (draft orders through create_order, two merchants)
  const book: number[] = []; const B = N("LOAD_BOOKINGS", 200), C = N("LOAD_CONCURRENCY", 20);
  const tb = now();
  await pool(B, C, (i) => timed(book, () => {
    const [org, user] = i % 2 ? [ORG.pearl, U.pearl] : [ORG.alamo, U.alamo]; const ref = uniq("LOAD-B");
    return as(user)((q) => q("select public.create_order($1, $2, $3)", [org, JSON.stringify(payload(ref, org)), `idem-${ref}`]));
  }));
  out.concurrent_bookings = { concurrency: C, ...stats(book), throughput_per_s: +(B / ((now() - tb) / 1000)).toFixed(1) };

  // 2-4. dispatch processing, offer acceptance contention, workflow-bearing transitions, settlement — in waves
  const plan: number[] = [], dispatch: number[] = [], accept: number[] = [], transition: number[] = [], settle: number[] = [];
  let contended = 0, singleWinner = 0;
  for (let w = 0; w < N("LOAD_WAVES", 8); w++) {
    const ids = await Promise.all([0, 1, 2].map((k) => bookReady(k % 2 ? ORG.pearl : ORG.alamo, k % 2 ? U.pearl : U.alamo, uniq(`LOAD-W${w}`))));
    await timed(plan, () => withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 3600e3))));
    const routes = (await svc<{ route_id: string }>("select distinct route_id::text from public.delivery_orders where id = any($1::uuid[]) and route_id is not null", [ids])).map((r) => r.route_id);
    for (const r of routes) {
      const d = await timed(dispatch, () => withService(U.ops, (q) => dispatchRoute(q, r, 2)));
      if (d.economics?.status !== "approved" || d.offers.length === 0) continue;
      // every offered courier accepts at the same moment: exactly one may win
      const res = await Promise.allSettled(d.offers.map((o) => timed(accept, () => as(o.courier)((q) => q("select public.accept_offer($1)", [o.offerId])))));
      if (d.offers.length > 1) { contended++; if (res.filter((x) => x.status === "fulfilled").length === 1) singleWinner++; }
      const [route] = await svc<{ courier_user_id: string }>("select courier_user_id::text from public.routes where id = $1", [r]);
      const rows = await svc<{ id: string; org: string }>("select id::text, organization_id::text org from public.delivery_orders where route_id = $1", [r]);
      const orders = rows.map((x) => x.id); const orgOf = new Map(rows.map((x) => [x.id, x.org]));
      for (const id of orders) for (const s of ["arrived_pickup", "picked_up", "in_transit", "arrived_dropoff"]) {
        if (s === "picked_up") await as(route!.courier_user_id)((q) => q("select public.record_custody_event($1, 'pickup_scan', $2, null, null, '{}', null, null, now())", [id, uniq("pk")]));
        await timed(transition, () => as(route!.courier_user_id)((q) => q("select public.transition_order($1, $2)", [id, s])));
      }
      for (const id of orders) {
        await as(route!.courier_user_id)((q) => q("select public.record_custody_event($1, 'delivery_photo', $2, $3, $4, '{}', null, null, now())", [id, uniq("dl"), "d".repeat(64), `evidence/${orgOf.get(id)}/${id}/d.jpg`]));
        await timed(transition, () => as(route!.courier_user_id)((q) => q("select public.transition_order($1, 'delivered')", [id])));
        await timed(settle, () => as(U.fin)((q) => q("select public.settle_order($1)", [id])));
      }
    }
  }
  out.dispatch_processing = { planning_run: stats(plan), dispatch_route: stats(dispatch) };
  out.offer_acceptance_contention = { accept_latency: stats(accept), contended_routes: contended, exactly_one_winner: singleWinner };
  out.workflow_execution = { note: "transition_order latency, including the workflow, outbox and audit triggers it fires", ...stats(transition) };
  out.settlement_throughput = { settle_order: stats(settle), per_s: settle.length ? +(1000 / (settle.reduce((a, b) => a + b, 0) / settle.length)).toFixed(1) : null };

  // 5. queue processing: synthetic events with no handler (completed as skipped), two workers in parallel
  await admin.query("update app_private.outbox set status = 'done', processed_at = now() where status = 'pending'");   // drain prior work out of the measurement
  const E = N("LOAD_EVENTS", 2000);
  await admin.query("select app_private.emit('load.synthetic', null, 'e' || g, '{}') from generate_series(1, $1) g", [E]);
  const batch: number[] = []; const tq = now(); let done = 0;
  while (done < E) {
    const rs = await Promise.all([timed(batch, () => processBatch(50, "worker.load-a")), timed(batch, () => processBatch(50, "worker.load-b"))]);
    const d = rs.reduce((a, r) => a + r.done, 0); done += d; if (d === 0) break;
  }
  const dup = (await admin.query("select count(*)::int n from app_private.outbox where topic = 'load.synthetic' and (status <> 'done' or attempts <> 1)")).rows[0].n;
  out.queue_processing = { events: E, processed: done, not_exactly_once: dup, batch_of_50: stats(batch), events_per_s: +(done / ((now() - tq) / 1000)).toFixed(0) };

  // 6. dashboard latency: the reads behind the founder, ops and finance pages
  const dash: Record<string, number[]> = { ops_health: [], intervention_queue: [], refresh_interventions: [], trial_balance: [], merchant_statement: [], export_journal: [] };
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  for (let i = 0; i < 100; i++) {
    await timed(dash.ops_health!, () => as(U.hq)((q) => q("select public.ops_health()")));
    await timed(dash.intervention_queue!, () => as(U.hq)((q) => q("select * from public.intervention_queue order by severity_rank, due_at limit 50")));
    await timed(dash.refresh_interventions!, () => as(U.hq)((q) => q("select public.refresh_interventions()")));
    await timed(dash.trial_balance!, () => as(U.fin)((q) => q("select * from public.trial_balance()")));
    await timed(dash.merchant_statement!, () => as(U.alamoOwner)((q) => q("select public.merchant_statement($1, $2::date - 30, $2::date)", [ORG.alamo, today])));
    await timed(dash.export_journal!, () => as(U.fin)((q) => q("select count(*) from public.export_journal($1::date - 30, $1::date)", [today])));
  }
  out.dashboard_latency = Object.fromEntries(Object.entries(dash).map(([k, v]) => [k, stats(v)]));

  // 7. soak: an open-loop producer at a fixed rate (bookings + synthetic events) while a consumer runs the real worker loop
  //    pattern (tick back-to-back while busy, idle wait when empty). Per 10 s window: tick latency, booking latency, event
  //    end-to-end latency (created -> processed) and the backlog; then the drain time once production stops.
  const S = N("LOAD_SOAK_SECONDS", 60), RATE = N("LOAD_SOAK_EVENTS_PER_S", 100);
  await admin.query("update app_private.outbox set status = 'done', processed_at = now() where status = 'pending'");
  let producing = true, errors = 0, ticks = 0; const wTick: number[] = [], wBook: number[] = [];
  const producer = (async () => {
    let sec = 0;
    while (producing) {
      const t = Date.now(); const ref = uniq("LOAD-S");
      await timed(wBook, () => as(U.alamo)((q) => q("select public.create_order($1, $2, $3)", [ORG.alamo, JSON.stringify(payload(ref, ORG.alamo)), `idem-${ref}`]))).catch(() => errors++);
      await admin.query("select app_private.emit('load.soak', null, $1 || '-' || g, '{}') from generate_series(1, $2) g", [`s${sec++}`, RATE]);
      await new Promise((r) => setTimeout(r, Math.max(0, 1000 - (Date.now() - t))));
    }
  })();
  const consumer = (async () => {
    while (producing || (await admin.query("select 1 from app_private.outbox where status = 'pending' and next_attempt_at <= now() limit 1")).rowCount) {
      const r = await timed(wTick, () => tick("worker.soak", { evaluate: ticks++ % 15 === 0 })).catch(() => { errors++; return null; });
      if (!r || r.done + r.failed === 0) await new Promise((res) => setTimeout(res, 50));
    }
  })();
  const windows: Record<string, unknown>[] = []; const tStart = Date.now();
  while (Date.now() - tStart < S * 1000) {
    await new Promise((r) => setTimeout(r, 10_000));
    const e2e = (await admin.query<{ ms: number }>("select extract(epoch from processed_at - created_at) * 1000 ms from app_private.outbox where topic = 'load.soak' and status = 'done' and processed_at > now() - interval '10 seconds'")).rows.map((x) => Number(x.ms));
    const backlog = (await admin.query("select count(*)::int n from app_private.outbox where status = 'pending'")).rows[0].n;
    windows.push({ window: windows.length + 1, backlog, tick: stats(wTick.splice(0)), booking: stats(wBook.splice(0)), event_end_to_end_ms: stats(e2e) });
  }
  producing = false; const tDrain = Date.now(); await producer; await consumer;
  const lost = (await admin.query("select count(*)::int n from app_private.outbox where topic = 'load.soak' and status <> 'done'")).rows[0].n;
  out.soak = { seconds: S, events_per_s: RATE, bookings_per_s: 1, ticks, errors, drain_ms_after_stop: Date.now() - tDrain, soak_events_not_done: lost, windows };

  const report = { generated_by: "scripts/load/load-test.ts", label: "LOCAL MEASUREMENT — not hosted capacity",
    environment: { node: process.version, cpus: os.cpus().length, cpu_model: os.cpus()[0]?.model, memory_gb: +(os.totalmem() / 2 ** 30).toFixed(1),
      database: "local PostgreSQL (with-db.sh, synthetic seed), single instance, same host" },
    at: new Date().toISOString(), duration_s: Math.round((Date.now() - t0) / 1000), results: out };
  await mkdir("docs/execution/evidence", { recursive: true });
  await writeFile("docs/execution/evidence/load-local.json", JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  await admin.end(); await closePool();
}
void main().catch(async (e) => { console.error(e); await admin.end(); await closePool(); process.exit(1); });

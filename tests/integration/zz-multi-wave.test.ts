import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { closePool, withService, withUser, type Q } from "@/server/db";
import { dispatchRoute, planTerritory, quoteDraftOrder } from "@/server/services/operations";
import { processBatch, tick } from "@/server/worker";

/**
 * B53 — synthetic multi-wave rehearsal (runs after G49 against the same seeded database). Three consecutive waves
 * (morning, midday, evening) on one synthetic day: book, quote, plan, revalidate and offer, run, settle, drain. Invariants are
 * asserted after every wave AND across waves (no order billed twice, courier pay posted once per route, ledger balanced,
 * outbox drained, nothing left operational). Courier targets (>= $20/h excluding tips, >= 3 deliveries/h) are founder TARGETS,
 * not policy constraints: they are measured and written to evidence, never asserted as met. Empty-mile share is not measured
 * (distances are approximate without a routing provider). Waves share one clock: courier availability is seeded per day, so
 * this rehearses volume and repetition, not calendar rollover.
 */
const U = { ops: "00000000-0000-0000-0000-0000000000f2", fin: "00000000-0000-0000-0000-0000000000f3",
  alamo: "00000000-0000-0000-0000-0000000000a2", pearl: "00000000-0000-0000-0000-0000000000b1" };
const ALAMO = "10000000-0000-0000-0000-00000000000a", PEARL = "10000000-0000-0000-0000-00000000000b";
const TERRITORY = "20000000-0000-0000-0000-000000000001";
const as = (sub: string) => <T>(fn: (q: Q) => Promise<T>) => withUser({ sub, aal: "aal2" }, fn);
const svc = <T>(sql: string, p: unknown[] = []) => withService(null, (q) => q<T>(sql, p));
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
let evt = 0;
const ev = () => `wave-evt-${String(++evt).padStart(4, "0")}`;
const PICKUP: Record<string, [number, number]> = { [ALAMO]: [29.4106, -98.4936], [PEARL]: [29.4430, -98.4810] };
const DROPS: [number, number][] = [[29.4760, -98.4651], [29.4600, -98.4700], [29.4300, -98.4950], [29.4200, -98.5000], [29.4650, -98.4600], [29.4550, -98.4750]];
const WAVES = ["MORNING", "MIDDAY", "EVENING"] as const;

type Route = { id: string; courier: string; pay: number; minutes: number; orders: string[] };
const all = { orders: [] as string[], routes: [] as Route[], kpi: [] as Record<string, unknown>[] };
const trialBalance = async () => (await as(U.fin)((q) => q<{ balance_cents: string }>("select * from public.trial_balance()"))).reduce((s, r) => s + Number(r.balance_cents), 0);

afterAll(async () => {
  await mkdir(path.join(process.cwd(), "docs/execution/evidence"), { recursive: true });
  await writeFile(path.join(process.cwd(), "docs/execution/evidence/rehearsal-multi-wave.json"), JSON.stringify({
    scope: "synthetic local rehearsal; simulated payments; approximate distances; not a hosted or staffed rehearsal (R12/R49 stay open)",
    targets: { courier_hourly_cents_excluding_tips: 2000, deliveries_per_hour: 3, empty_mile_share_max: 0.2 },
    empty_miles: "NOT_MEASURED (no routing provider; distances approximate)", waves: all.kpi }, null, 2) + "\n");
  await admin.end(); await closePool();
});

async function runWave(wave: (typeof WAVES)[number], i: number) {
  const ids: string[] = [];
  const book = DROPS.map((d, k) => ({ user: k % 2 ? U.pearl : U.alamo, org: k % 2 ? PEARL : ALAMO, ref: `WAVE-${wave}-${k + 1}`, drop: d, id: "" }));
  for (const b of book) {
    const body = { pickup_address: `${b.ref} pickup, San Antonio, TX`, pickup_postal_code: "78210", pickup_lat: PICKUP[b.org]![0], pickup_lng: PICKUP[b.org]![1],
      dropoff_address: `${b.ref} dropoff, San Antonio, TX`, dropoff_postal_code: "78209", dropoff_lat: b.drop[0], dropoff_lng: b.drop[1],
      recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 1500, merchant_reference: b.ref };
    const id = (await as(b.user)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [b.org, JSON.stringify(body), `idem-${b.ref}`])))[0]!.id;
    await withService(U.ops, (q) => quoteDraftOrder(q, id));
    await as(b.user)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [id]); await q("select public.transition_order($1, 'ready_for_pickup')", [id]); });
    ids.push(id); b.id = id;
  }
  const plan = await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + (60 + i * 30) * 60000)));
  expect(plan.unroutable, wave).toEqual([]);
  const routed = await svc<{ id: string; route_id: string }>("select id::text, route_id::text from public.delivery_orders where id = any($1::uuid[])", [ids]);
  const routes: Route[] = [...new Set(routed.map((r) => r.route_id))].map((id) => ({ id, courier: "", pay: 0, minutes: 0, orders: routed.filter((x) => x.route_id === id).map((x) => x.id) }));
  for (const r of routes) {
    const { offers, economics } = await withService(U.ops, (q) => dispatchRoute(q, r.id, 2));
    expect(economics?.status, `${wave} ${JSON.stringify(economics)}`).toBe("approved");
    const o = offers[0]!;
    await as(o.courier)((q) => q("select public.accept_offer($1)", [o.offerId]));
    const meta = (await svc<{ est_minutes: number }>("select est_minutes from public.routes where id = $1", [r.id]))[0]!;
    Object.assign(r, { courier: o.courier, pay: o.payCents, minutes: meta.est_minutes });
    await as(o.courier)(async (q) => {
      for (const id of r.orders) {
        await q("select public.transition_order($1, 'arrived_pickup')", [id]);
        await q("select public.record_custody_event($1, 'pickup_scan', $2, null, null, '{}', null, null, now())", [id, ev()]);
        await q("select public.transition_order($1, 'picked_up')", [id]);
        await q("select public.transition_order($1, 'in_transit')", [id]);
      }
      for (const id of r.orders) {
        await q("select public.transition_order($1, 'arrived_dropoff')", [id]);
        const org = book.find((b) => b.id === id)!.org;
        await q("select public.record_custody_event($1, 'delivery_photo', $2, $3, $4, '{}', null, null, now())", [id, ev(), "e".repeat(64), `evidence/${org}/${id}/delivery.jpg`]);
        await q("select public.transition_order($1, 'delivered')", [id]);
      }
    });
    expect((await svc<{ status: string }>("select status from public.routes where id = $1", [r.id]))[0]!.status).toBe("completed");
  }
  await as(U.fin)(async (q) => { for (const id of ids) await q("select public.settle_order($1)", [id]); });
  for (let k = 0; k < 20; k++) { const b = await processBatch(50); if (b.done + b.failed === 0) break; }
  await tick(`worker.wave-${wave.toLowerCase()}`, { evaluate: true });
  all.orders.push(...ids); all.routes.push(...routes);
  const hours = routes.reduce((s, r) => s + r.minutes, 0) / 60, pay = routes.reduce((s, r) => s + r.pay, 0);
  all.kpi.push({ wave, orders: ids.length, routes: routes.length, route_hours: Number(hours.toFixed(2)),
    guaranteed_pay_cents: pay, pay_per_route_hour_cents: hours ? Math.round(pay / hours) : null,
    deliveries_per_route_hour: hours ? Number((ids.length / hours).toFixed(2)) : null,
    meets_hourly_target: hours ? pay / hours >= 2000 : null, meets_density_target: hours ? ids.length / hours >= 3 : null,
    // B61: the measures are not interchangeable. pay_per_route_hour above is GROSS guaranteed pay per PLANNER route-hour;
    // the binding policy measure is estimated NET per ENGAGED hour (DB-recomputed at acceptance), tips excluded.
    measures: await svc<{ route: string; gross_per_engaged_hour_cents: number; est_net_per_engaged_hour_cents: number; est_net_per_working_hour_cents_kpi: number; engaged_minutes: number }>(
      `select o.route_id::text route, (o.acceptance_economics->'measures'->>'gross_per_engaged_hour_cents')::int gross_per_engaged_hour_cents,
              (o.acceptance_economics->'measures'->>'est_net_per_engaged_hour_cents')::int est_net_per_engaged_hour_cents,
              (o.acceptance_economics->'measures'->>'est_net_per_working_hour_cents_kpi')::int est_net_per_working_hour_cents_kpi,
              (o.acceptance_economics->'breakdown'->>'engaged_minutes')::int engaged_minutes
         from public.route_offers o where o.route_id = any($1::uuid[]) and o.status = 'accepted'`, [routes.map((r) => r.id)]) });
  return ids;
}

describe("B53 synthetic multi-wave rehearsal", () => {
  WAVES.forEach((wave, i) => {
    it(`${wave}: booked, routed, run, settled and drained with every invariant intact`, async () => {
      const ids = await runWave(wave, i);
      const st = await svc<{ status: string }>("select status from public.delivery_orders where id = any($1::uuid[])", [ids]);
      expect(st.every((s) => ["closed", "settled", "settlement_pending"].includes(s.status)), JSON.stringify(st)).toBe(true);
      expect(await trialBalance()).toBe(0);
      const pending = (await admin.query("select count(*)::int n from app_private.outbox where (status = 'pending' and next_attempt_at <= now()) or status = 'processing'")).rows[0].n;
      expect(pending).toBe(0);
      const dead = (await admin.query("select count(*)::int n from app_private.outbox where status = 'dead'")).rows[0].n;
      expect(dead).toBe(0);
    }, 120_000);
  });

  it("across waves: each order billed once at its quote; courier pay posted once per route; no order left operational", async () => {
    expect(new Set(all.orders).size).toBe(all.orders.length);
    const billed = await svc<{ order_id: string; n: string; rev: string; quoted: string }>(
      `select d.id::text order_id, count(distinct e.id) n, coalesce(-sum(l.amount_cents) filter (where l.account_code = '4000'), 0) rev, d.quoted_price_cents quoted
         from public.delivery_orders d join public.journal_entries e on e.order_id = d.id join public.journal_lines l on l.entry_id = e.id
        where d.id = any($1::uuid[]) group by d.id`, [all.orders]);
    expect(billed.length).toBe(all.orders.length);
    expect(billed.every((b) => Number(b.rev) === Number(b.quoted)), JSON.stringify(billed.filter((b) => Number(b.rev) !== Number(b.quoted)))).toBe(true);
    for (const r of all.routes) {
      const acc = await svc<{ amount: string; couriers: string }>(
        "select -sum(l.amount_cents) amount, count(distinct l.courier_user_id) couriers from public.journal_lines l join public.journal_entries e on e.id = l.entry_id where e.order_id = any($1::uuid[]) and l.account_code = '2000'", [r.orders]);
      expect(Number(acc[0]!.amount)).toBe(r.pay);
      expect(Number(acc[0]!.couriers)).toBe(1);
    }
    const open = await svc<{ n: string }>("select count(*) n from public.delivery_orders where id = any($1::uuid[]) and status in ('draft','confirmed','ready_for_pickup','planned','assigned','in_transit')", [all.orders]);
    expect(Number(open[0]!.n)).toBe(0);
    expect(all.kpi).toHaveLength(WAVES.length);
  });
});

import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { closePool, withService, withUser, type Q } from "@/server/db";
import { dispatchRoute, planTerritory, quoteDraftOrder } from "@/server/services/operations";
import { processBatch, tick } from "@/server/worker";

/**
 * G49 — full synthetic San Antonio operating day (runs last, against the shared seeded database).
 * Two merchants book a morning wave across central San Antonio. Ops plans the territory; every planned route is
 * revalidated and offered; couriers run their routes. One recipient is unavailable (failed attempt with evidence, then a
 * return). Finance settles the day; the worker drains the outbox; alerts are evaluated. Business, financial and audit
 * outcomes are asserted. All data is synthetic and no external call is made: payments are the simulated provider,
 * distances are approximate, notifications are captured only.
 */
const U = {
  ops: "00000000-0000-0000-0000-0000000000f2", fin: "00000000-0000-0000-0000-0000000000f3",
  alamo: "00000000-0000-0000-0000-0000000000a2", pearl: "00000000-0000-0000-0000-0000000000b1",
};
const ALAMO = "10000000-0000-0000-0000-00000000000a", PEARL = "10000000-0000-0000-0000-00000000000b";
const TERRITORY = "20000000-0000-0000-0000-000000000001";
const as = (sub: string) => <T>(fn: (q: Q) => Promise<T>) => withUser({ sub, aal: "aal2" }, fn);
const sha = (c: string) => c.repeat(64);
let evt = 0;
const ev = () => `day-evt-${String(++evt).padStart(4, "0")}`;

// Synthetic stops around downtown, Southtown, Alamo Heights and the Pearl (approximate coordinates).
const PICKUP: Record<string, [number, number]> = { [ALAMO]: [29.4106, -98.4936], [PEARL]: [29.4430, -98.4810] };
const DROPS: [number, number][] = [[29.4760, -98.4651], [29.4600, -98.4700], [29.4300, -98.4950], [29.4200, -98.5000], [29.4650, -98.4600], [29.4550, -98.4750]];
const BOOK = [
  ...DROPS.slice(0, 4).map((d, i) => ({ user: U.alamo, org: ALAMO, ref: `DAY-ALAMO-${i + 1}`, drop: d })),
  ...DROPS.slice(2).map((d, i) => ({ user: U.pearl, org: PEARL, ref: `DAY-PEARL-${i + 1}`, drop: d })),
];
const FAIL_REF = "DAY-PEARL-2";

const day = { orders: new Map<string, { id: string; org: string }>(), routes: [] as { id: string; courier: string; pay: number; orders: string[] }[] };
const svc = <T>(sql: string, p: unknown[] = []) => withService(null, (q) => q<T>(sql, p));
const trialBalance = async () => (await as(U.fin)((q) => q<{ balance_cents: string }>("select * from public.trial_balance()"))).reduce((s, r) => s + Number(r.balance_cents), 0);
const statusOf = async (ids: string[]) => new Map((await svc<{ id: string; status: string }>("select id::text, status from public.delivery_orders where id = any($1::uuid[])", [ids])).map((r) => [r.id, r.status]));

afterAll(closePool);

describe("G49 full synthetic San Antonio operating day", () => {
  it("08:00 merchants book the morning wave (quoted with the active policy, idempotent)", async () => {
    for (const b of BOOK) {
      const body = { pickup_address: `${b.ref} pickup, San Antonio, TX`, pickup_postal_code: "78210", pickup_lat: PICKUP[b.org]![0], pickup_lng: PICKUP[b.org]![1],
        dropoff_address: `${b.ref} dropoff, San Antonio, TX`, dropoff_postal_code: "78209", dropoff_lat: b.drop[0], dropoff_lng: b.drop[1],
        recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 1500, merchant_reference: b.ref };
      const [{ id }] = await as(b.user)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [b.org, JSON.stringify(body), `idem-${b.ref}`])) as [{ id: string }];
      const again = await as(b.user)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [b.org, JSON.stringify(body), `idem-${b.ref}`]));
      expect(again[0]!.id).toBe(id); // a double-submitted booking is the same order
      await withService(U.ops, (q) => quoteDraftOrder(q, id));
      await as(b.user)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [id]); await q("select public.transition_order($1, 'ready_for_pickup')", [id]); });
      day.orders.set(b.ref, { id, org: b.org });
    }
    const quoted = await svc<{ n: string }>("select count(*) n from public.delivery_orders d join public.order_quotes oq on oq.id = d.current_quote_id where d.id = any($1::uuid[]) and d.quoted_price_cents = oq.price_cents and oq.price_cents > 0 and oq.pricing_version <> '' and oq.economically_viable", [[...day.orders.values()].map((o) => o.id)]);
    expect(Number(quoted[0]!.n)).toBe(BOOK.length);
  });

  it("09:00 ops plans the territory; every order is routed; each route discloses its distance quality", async () => {
    const res = await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 60 * 60000)));
    expect(res.unroutable).toEqual([]);
    const ids = new Set([...day.orders.values()].map((o) => o.id));
    const routed = await svc<{ id: string; route_id: string }>("select id::text, route_id::text from public.delivery_orders where id = any($1::uuid[])", [[...ids]]);
    expect(routed.every((r) => r.route_id)).toBe(true);
    const routeIds = [...new Set(routed.map((r) => r.route_id))];
    expect(res.created.map((c) => c.routeId).sort()).toEqual(routeIds.sort());
    expect(res.created.every((c) => c.quality === "APPROXIMATE")).toBe(true); // no provider configured: never presented as verified
    for (const r of routeIds) day.routes.push({ id: r, courier: "", pay: 0, orders: routed.filter((x) => x.route_id === r).map((x) => x.id) });
  });

  it("09:15 each route is revalidated on live revenue and offered; a courier accepts at or above the floor", async () => {
    for (const r of day.routes) {
      const { offers, economics } = await withService(U.ops, (q) => dispatchRoute(q, r.id, 2));
      expect(economics?.status, JSON.stringify(economics)).toBe("approved");
      expect(economics!.contribution_cents).toBeGreaterThanOrEqual(economics!.min_contribution_cents);
      const o = offers[0]!;
      await as(o.courier)((q) => q("select public.accept_offer($1)", [o.offerId]));
      // other offers for the route are withdrawn, never double-assigned
      const assigned = await svc<{ courier_user_id: string }>("select courier_user_id::text from public.routes where id = $1", [r.id]);
      expect(assigned[0]!.courier_user_id).toBe(o.courier);
      Object.assign(r, { courier: o.courier, pay: o.payCents });
      // run the route now (couriers work routes one after another)
      const failId = day.orders.get(FAIL_REF)!.id;
      await as(o.courier)(async (q) => {
        for (const id of r.orders) {
          await q("select public.transition_order($1, 'arrived_pickup')", [id]);
          await q("select public.record_custody_event($1, 'pickup_scan', $2, null, null, '{}', null, null, now())", [id, ev()]);
          await q("select public.transition_order($1, 'picked_up')", [id]);
          await q("select public.transition_order($1, 'in_transit')", [id]);
        }
        for (const id of r.orders) {
          const org = [...day.orders.values()].find((x) => x.id === id)!.org;
          await q("select public.transition_order($1, 'arrived_dropoff')", [id]);
          if (id === failId) {
            await q("select public.record_custody_event($1, 'failed_attempt_photo', $2, $3, $4, '{}', 29.47, -98.47, now())", [id, ev(), sha("f"), `evidence/${org}/${id}/attempt.jpg`]);
            await q("select public.report_delivery_failure($1, 'recipient_unavailable', 'no answer at door; synthetic day')", [id]);
          } else {
            await q("select public.record_custody_event($1, 'delivery_photo', $2, $3, $4, '{}', null, null, now())", [id, ev(), sha("d"), `evidence/${org}/${id}/delivery.jpg`]);
            await q("select public.transition_order($1, 'delivered')", [id]);
          }
        }
      });
      if (r.orders.includes(failId)) {
        await as(U.ops)((q) => q("select public.transition_order($1, 'return_required', 'recipient unavailable; return to merchant')", [failId]));
        await as(o.courier)(async (q) => {
          await q("select public.record_custody_event($1, 'return_handoff', $2, null, null, '{\"received_by\":\"merchant counter\"}', null, null, now())", [failId, ev()]);
          await q("select public.transition_order($1, 'returned')", [failId]);
        });
      }
      const rs = await svc<{ status: string }>("select status from public.routes where id = $1", [r.id]);
      expect(rs[0]!.status).toBe("completed");
    }
  });

  it("13:00 the failed attempt is an exception with evidence; every other order is delivered", async () => {
    const all = [...day.orders.values()].map((o) => o.id);
    const st = await statusOf(all);
    const failId = day.orders.get(FAIL_REF)!.id;
    expect(st.get(failId)).toBe("returned");
    expect([...st].filter(([id]) => id !== failId).every(([, s]) => s === "delivered")).toBe(true);
    const ex = await svc<{ kind: string }>("select kind from public.exceptions where order_id = $1", [failId]);
    expect(ex.map((e) => e.kind)).toContain("recipient_unavailable");
    const custody = await svc<{ n: string }>("select count(*) n from public.custody_events where order_id = any($1::uuid[])", [all]);
    expect(Number(custody[0]!.n)).toBe(all.length * 2 + 1); // pickup + delivery/attempt each, + the return hand-off
  });

  it("17:00 finance settles the day; courier pay posts exactly once per route; the ledger balances", async () => {
    const failId = day.orders.get(FAIL_REF)!.id;
    await as(U.fin)(async (q) => {
      for (const { id } of day.orders.values()) await q(id === failId ? "select public.settle_returned_order($1)" : "select public.settle_order($1)", [id]);
    });
    const all = [...day.orders.values()].map((o) => o.id);
    expect([...(await statusOf(all)).values()].every((s) => s === "closed" || s === "settlement_pending" || s === "settled")).toBe(true);
    for (const r of day.routes) {
      const acc = await svc<{ amount: string; courier: string }>(
        "select -sum(l.amount_cents) amount, min(l.courier_user_id::text) courier from public.journal_lines l join public.journal_entries e on e.id = l.entry_id where e.order_id = any($1::uuid[]) and l.account_code = '2000'", [r.orders]);
      const { pay } = (await svc<{ pay: number }>("select courier_pay_cents pay from public.routes where id = $1", [r.id]))[0]!;
      expect(Number(acc[0]!.amount)).toBe(pay);
      expect(acc[0]!.courier).toBe(r.courier);
    }
    const rev = await svc<{ cents: string }>(
      "select coalesce(-sum(l.amount_cents),0) cents from public.journal_lines l join public.journal_entries e on e.id = l.entry_id where e.order_id = any($1::uuid[]) and l.account_code = '4000'", [all.filter((x) => x !== failId)]);
    const quoted = await svc<{ cents: string }>("select sum(quoted_price_cents) cents from public.delivery_orders where id = any($1::uuid[])", [all.filter((x) => x !== failId)]);
    expect(Number(rev[0]!.cents)).toBe(Number(quoted[0]!.cents)); // every delivered order billed exactly its quote
    expect(await trialBalance()).toBe(0);
  });

  it("18:00 the worker drains the day's events; alerts are evaluated; every financial action is audited", async () => {
    for (let i = 0; i < 20; i++) { const b = await processBatch(50); if (b.done + b.failed === 0) break; }
    const t = await tick("worker.day", { evaluate: true });
    expect(t.alerts?.active ?? []).not.toContain("dead_letters");
    // app_private is not readable by service_role, so the drain is checked over the local superuser connection. (Before B53 this
    // query named a non-existent column under a role that cannot read the table and swallowed the error, so it never checked.)
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    const pending = (await admin.query("select count(*)::int n from app_private.outbox where (status = 'pending' and next_attempt_at <= now()) or status = 'processing'")).rows;
    await admin.end();
    expect(pending[0].n).toBe(0);
    // every status change is in the append-only order history; every settlement is a ledger entry with an idempotency key
    const ids = [...day.orders.values()].map((o) => o.id);
    const hist = await svc<{ n: string }>(
      "select count(*) n from public.order_events where order_id = any($1::uuid[])", [ids]);
    expect(Number(hist[0]!.n)).toBeGreaterThanOrEqual(ids.length * 8);
    const entries = await svc<{ n: string }>("select count(distinct order_id) n from public.journal_entries where order_id = any($1::uuid[])", [ids]);
    expect(Number(entries[0]!.n)).toBe(ids.length);
    // nothing from the day is left in an operational state
    const open = await svc<{ n: string }>("select count(*) n from public.delivery_orders where id = any($1::uuid[]) and status in ('ready_for_pickup','planned','assigned','in_transit')", [[...day.orders.values()].map((o) => o.id)]);
    expect(Number(open[0]!.n)).toBe(0);
  });
});

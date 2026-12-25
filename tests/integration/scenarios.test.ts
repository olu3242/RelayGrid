import { afterAll, describe, expect, it } from "vitest";
import { closePool, withService, withUser, type Q } from "@/server/db";
import { dispatchRoute, planTerritory, quoteDraftOrder } from "@/server/services/operations";
import { runGovernedAgent } from "@/server/services/agents";

// Golden scenarios G03, G04, G05, G10, G11, G18 against the seeded synthetic database (runs after golden.test.ts).
const U = {
  hq: "00000000-0000-0000-0000-0000000000f1", ops: "00000000-0000-0000-0000-0000000000f2", fin: "00000000-0000-0000-0000-0000000000f3",
  alamo: "00000000-0000-0000-0000-0000000000a2", pearl: "00000000-0000-0000-0000-0000000000b1", courier: "00000000-0000-0000-0000-0000000000e1",
};
const ALAMO = "10000000-0000-0000-0000-00000000000a", PEARL = "10000000-0000-0000-0000-00000000000b";
const TERRITORY = "20000000-0000-0000-0000-000000000001";
const as = (sub: string) => <T>(fn: (q: Q) => Promise<T>) => withUser({ sub, aal: "aal2" }, fn);
const one = async <T>(p: Promise<T[]>) => (await p)[0]!;
const sha = (c: string) => c.repeat(64);
let evt = 0;
const ev = () => `scn-evt-${String(++evt).padStart(4, "0")}`;

const order = (ref: string, pickup: [number, number], dropoff: [number, number]) => ({
  pickup_address: `${ref} pickup, San Antonio, TX`, pickup_postal_code: "78210", pickup_lat: pickup[0], pickup_lng: pickup[1],
  dropoff_address: `${ref} dropoff, San Antonio, TX`, dropoff_postal_code: "78209", dropoff_lat: dropoff[0], dropoff_lng: dropoff[1],
  recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 2000, merchant_reference: ref,
});

async function readyOrder(user: string, org: string, ref: string, pickup: [number, number] = [29.4106, -98.4936], dropoff: [number, number] = [29.476, -98.4651]) {
  const { id } = await one(as(user)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [org, JSON.stringify(order(ref, pickup, dropoff)), `idem-${ref}`])));
  await withService(U.ops, (q) => quoteDraftOrder(q, id));
  await as(user)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [id]); await q("select public.transition_order($1, 'ready_for_pickup')", [id]); });
  return id;
}
async function planOne(start = new Date(Date.now() + 60 * 60000)) {
  const res = await withService(U.ops, (q) => planTerritory(q, TERRITORY, start));
  expect(res.unroutable).toEqual([]);
  expect(res.created).toHaveLength(1);
  return res.created[0]!;
}
// Production path: RELAY ranks and prices per courier (actual repositioning), the DB re-checks floors and contribution.
async function offerAndAccept(route: string, courier: string) {
  const { ranked, offers } = await withService(U.ops, (q) => dispatchRoute(q, route, 3));
  const offer = offers.find((o) => o.courier === courier);
  expect(offer, JSON.stringify(ranked.find((r) => r.userId === courier))).toBeDefined();
  await as(courier)((q) => q("select public.accept_offer($1)", [offer!.offerId]));
  return offer!.payCents;
}
async function pickUp(courier: string, ids: string[]) {
  await as(courier)(async (q) => {
    for (const o of ids) {
      await q("select public.transition_order($1, 'arrived_pickup')", [o]);
      await q("select public.record_custody_event($1, 'pickup_scan', $2, null, null, '{}', null, null, now())", [o, ev()]);
      await q("select public.transition_order($1, 'picked_up')", [o]);
      await q("select public.transition_order($1, 'in_transit')", [o]);
    }
  });
}
async function deliver(courier: string, org: string, ids: string[]) {
  await as(courier)(async (q) => {
    for (const o of ids) {
      await q("select public.transition_order($1, 'arrived_dropoff')", [o]);
      await q("select public.record_custody_event($1, 'delivery_photo', $2, $3, $4, '{}', null, null, now())", [o, ev(), sha("d"), `evidence/${org}/${o}/delivery.jpg`]);
      await q("select public.transition_order($1, 'delivered')", [o]);
    }
  });
}
const status = (id: string) => one(withService(U.ops, (q) => q<{ status: string }>("select status from public.delivery_orders where id = $1", [id]))).then((r) => r.status);
const routeStatus = (id: string) => one(withService(U.ops, (q) => q<{ status: string }>("select status from public.routes where id = $1", [id]))).then((r) => r.status);
const trialBalanceZero = async () => {
  const tb = await as(U.fin)((q) => q<{ balance_cents: string }>("select * from public.trial_balance()"));
  return tb.reduce((s, r) => s + Number(r.balance_cents), 0) === 0;
};
const courierAccrual = (orderId: string) => withService(null, (q) => q<{ courier_user_id: string; amount: string }>(
  "select l.courier_user_id::text, -l.amount_cents amount from public.journal_lines l join public.journal_entries e on e.id = l.entry_id where e.order_id = $1 and l.account_code = '2000'", [orderId]));

afterAll(closePool);

describe("G03 multi-merchant consolidated route", () => {
  const ctx: Record<string, string> = {};
  it("two merchants' nearby orders are consolidated into one route", async () => {
    ctx.a = await readyOrder(U.alamo, ALAMO, "G03-ALAMO", [29.4106, -98.4936], [29.476, -98.4651]);
    ctx.b = await readyOrder(U.pearl, PEARL, "G03-PEARL", [29.4120, -98.4920], [29.4740, -98.4670]);
    const r = await planOne();
    expect(r.orders).toBe(2);
    ctx.route = r.routeId;
    const stops = await withService(U.ops, (q) => q<{ order_id: string; kind: string }>("select order_id::text, kind from public.route_stops where route_id = $1 order by seq", [ctx.route]));
    expect(new Set(stops.map((s) => s.order_id))).toEqual(new Set([ctx.a, ctx.b]));
    for (const o of [ctx.a, ctx.b]) expect(stops.findIndex((s) => s.order_id === o && s.kind === "pickup")).toBeLessThan(stops.findIndex((s) => s.order_id === o && s.kind === "dropoff"));
  });
  it("tenant isolation holds on a shared route", async () => {
    expect(await as(U.alamo)((q) => q("select 1 from public.delivery_orders where id = $1", [ctx.b]))).toHaveLength(0);
    expect(await as(U.pearl)((q) => q("select 1 from public.delivery_orders where id = $1", [ctx.a]))).toHaveLength(0);
  });
  it("delivered and settled: each merchant billed its own quote; courier pay split exactly across orders", async () => {
    await offerAndAccept(ctx.route!, U.courier);
    await pickUp(U.courier, [ctx.a!, ctx.b!]);
    await deliver(U.courier, ALAMO, [ctx.a!]);
    await deliver(U.courier, PEARL, [ctx.b!]);
    expect(await routeStatus(ctx.route!)).toBe("completed");
    await as(U.fin)(async (q) => { await q("select public.settle_order($1)", [ctx.a]); await q("select public.settle_order($1)", [ctx.b]); });
    const { pay } = await one(withService(null, (q) => q<{ pay: number }>("select courier_pay_cents pay from public.routes where id = $1", [ctx.route])));
    const split = [...(await courierAccrual(ctx.a!)), ...(await courierAccrual(ctx.b!))];
    expect(split.reduce((s, r) => s + Number(r.amount), 0)).toBe(pay);
    expect(split.every((r) => r.courier_user_id === U.courier)).toBe(true);
    expect(await trialBalanceZero()).toBe(true);
  });
});

describe("G10/G11 recipient unavailable → failed attempt with evidence → return → courier paid", () => {
  const ctx: Record<string, string> = {};
  it("setup: order planned, accepted, picked up, at the door", async () => {
    ctx.o = await readyOrder(U.alamo, ALAMO, "G10-RET");
    ctx.route = (await planOne()).routeId;
    await offerAndAccept(ctx.route, U.courier);
    await pickUp(U.courier, [ctx.o]);
    await as(U.courier)((q) => q("select public.transition_order($1, 'arrived_dropoff')", [ctx.o]));
  });
  it("G11: failing at the door without attempt evidence is rejected", async () => {
    await expect(as(U.courier)((q) => q("select public.report_delivery_failure($1, 'recipient_unavailable', 'no answer at door')", [ctx.o])))
      .rejects.toThrow(/requires a failed-attempt photo/);
    expect(await status(ctx.o!)).toBe("arrived_dropoff");
  });
  it("G11: with a hashed attempt photo the failure is recorded and an exception opens", async () => {
    await as(U.courier)(async (q) => {
      await q("select public.record_custody_event($1, 'failed_attempt_photo', $2, $3, $4, '{}', 29.476, -98.4651, now())", [ctx.o, ev(), sha("f"), `evidence/${ALAMO}/${ctx.o}/attempt.jpg`]);
      await q("select public.report_delivery_failure($1, 'recipient_unavailable', 'no answer at door')", [ctx.o]);
    });
    expect(await status(ctx.o!)).toBe("failed");
    const ex = await withService(null, (q) => q<{ kind: string }>("select kind from public.exceptions where order_id = $1", [ctx.o]));
    expect(ex.map((e) => e.kind)).toContain("recipient_unavailable");
    expect(await routeStatus(ctx.route!)).toBe("in_progress"); // package still in the vehicle
  });
  it("G10: ops starts the return; courier cannot close it without a hand-off record", async () => {
    await as(U.ops)((q) => q("select public.transition_order($1, 'return_required', 'recipient unavailable; return to merchant')", [ctx.o]));
    await expect(as(U.courier)((q) => q("select public.transition_order($1, 'returned')", [ctx.o]))).rejects.toThrow(/return hand-off/);
    await as(U.courier)(async (q) => {
      await q("select public.record_custody_event($1, 'return_handoff', $2, null, null, '{\"received_by\":\"shop counter\"}', null, null, now())", [ctx.o, ev()]);
      await q("select public.transition_order($1, 'returned')", [ctx.o]);
    });
    expect(await status(ctx.o!)).toBe("returned");
    expect(await routeStatus(ctx.route!)).toBe("completed");
  });
  it("G10: return settlement pays the courier once, books no merchant revenue, keeps the ledger balanced", async () => {
    await expect(as(U.fin)((q) => q("select public.settle_order($1)", [ctx.o]))).rejects.toThrow(/only delivered orders/);
    await as(U.fin)((q) => q("select public.settle_returned_order($1)", [ctx.o]));
    await expect(as(U.fin)((q) => q("select public.settle_returned_order($1)", [ctx.o]))).rejects.toThrow(/only returned orders/);
    expect(await status(ctx.o!)).toBe("closed");
    const acc = await courierAccrual(ctx.o!);
    expect(acc).toHaveLength(1);
    expect(Number(acc[0]!.amount)).toBeGreaterThanOrEqual(700);
    const rev = await withService(null, (q) => q("select 1 from public.journal_lines l join public.journal_entries e on e.id = l.entry_id where e.order_id = $1 and l.account_code = '4000'", [ctx.o]));
    expect(rev).toHaveLength(0);
    expect(await trialBalanceZero()).toBe(true);
  });
});

describe("G04 recurring scheduled merchant route", () => {
  it("schedule → idempotent generation → quote/confirm → planned route in the scheduled window", async () => {
    const tomorrow = new Date(Date.now() + 86_400_000).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
    const tpl = { ...order("", [29.4106, -98.4936], [29.476, -98.4651]) } as Record<string, unknown>;
    delete tpl.merchant_reference;
    const { id: sched } = await one(as(U.alamo)((q) => q<{ id: string }>(
      "select public.upsert_recurring_schedule(null, $1, 'G04 daily hospital run', $2, array[0,1,2,3,4,5,6], '09:00', '17:00', null, null, true)::text id", [ALAMO, JSON.stringify(tpl)])));
    expect(await one(withService(null, (q) => q<{ n: number }>("select public.generate_recurring_orders($1) n", [tomorrow])))).toEqual({ n: 1 });
    await withService(null, (q) => q("select public.generate_recurring_orders($1)", [tomorrow]));
    const gen = await withService(null, (q) => q<{ id: string; window_start: Date }>("select id::text, window_start from public.delivery_orders where recurring_schedule_id = $1", [sched]));
    expect(gen).toHaveLength(1); // retry-safe
    const o = gen[0]!.id;
    await withService(U.ops, (q) => quoteDraftOrder(q, o));
    await as(U.alamo)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [o]); await q("select public.transition_order($1, 'ready_for_pickup')", [o]); });
    const start = new Date(gen[0]!.window_start.getTime() + 30 * 60000);
    const r = await planOne(start);
    const { planned_start } = await one(withService(null, (q) => q<{ planned_start: Date }>("select planned_start from public.routes where id = $1", [r.routeId])));
    expect(planned_start.getTime()).toBe(start.getTime());
    expect(await status(o)).toBe("planned");
    await as(U.ops)((q) => q("select public.transition_order($1, 'cancelled', 'G04 test cleanup')", [o]));
  });
});

describe("G05 founder completes a delivery", () => {
  it("founder sets availability, accepts at floor-safe pay, delivers; pay accrues to the founder as courier pay", async () => {
    await as(U.hq)((q) => q("select public.set_my_availability(now() - interval '5 minutes', now() + interval '4 hours')"));
    const o = await readyOrder(U.alamo, ALAMO, "G05-FOUNDER");
    const { routeId } = await planOne(new Date(Date.now() + 30 * 60000));
    const cands = await withService(U.ops, (q) => q<{ user_id: string; is_founder: boolean; available: boolean; ineligibility: string[] }>("select * from public.courier_candidates($1)", [routeId]));
    expect(cands.find((c) => c.user_id === U.hq)).toMatchObject({ is_founder: true, available: true, ineligibility: [] });
    await offerAndAccept(routeId, U.hq);
    await pickUp(U.hq, [o]);
    await deliver(U.hq, ALAMO, [o]);
    await as(U.fin)((q) => q("select public.settle_order($1)", [o]));
    const acc = await courierAccrual(o);
    expect(acc).toEqual([expect.objectContaining({ courier_user_id: U.hq })]);
    expect(Number(acc[0]!.amount)).toBeGreaterThanOrEqual(700);
    expect(await trialBalanceZero()).toBe(true);
  });
});

describe("G18 AI recommendation violates policy", () => {
  it("a proposal for a forbidden action is recorded as denied and changes nothing", async () => {
    const before = await one(withService(null, (q) => q<{ v: string }>("select version v from public.active_policy('merchant_pricing')")));
    const rec = await withService(null, (q) => runGovernedAgent(q, "SAGE", { organizationId: null, trigger: "schedule.daily", input: {} },
      () => ({ action: "pricing_policy.change", capability: "read.metrics", payload: { base_cents: 1 }, confidence: 0.99, evidence: ["margin low"], estimatedCostCents: 0 })));
    expect(rec.status).toBe("denied");
    const { status: s, denial_reason } = await one(withService(null, (q) => q<{ status: string; denial_reason: string }>("select status, denial_reason from public.agent_runs where id = $1", [rec.runId])));
    expect(s).toBe("denied");
    expect(denial_reason).toMatch(/forbidden/i);
    const after = await one(withService(null, (q) => q<{ v: string }>("select version v from public.active_policy('merchant_pricing')")));
    expect(after.v).toBe(before.v);
  });
  it("a proposal outside the agent's capability grant is denied", async () => {
    const rec = await withService(null, (q) => runGovernedAgent(q, "SAGE", { organizationId: null, trigger: "schedule.daily", input: {} },
      () => ({ action: "route.plan", capability: "propose.route_plan", payload: {}, confidence: 0.95, evidence: ["x"], estimatedCostCents: 0 })));
    expect(rec.status).toBe("denied");
  });
});

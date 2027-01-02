import { afterAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import pg from "pg";
import { closePool, withAnon, withService } from "@/server/db";
import { tick } from "@/server/worker";
import { planCapacityAwareTerritory } from "@/server/services/capacity-dispatch";
import { planTerritory, quoteDraftOrder } from "@/server/services/operations";
import { keepOfferingRescues, offerRescue } from "@/server/services/rescue";
import { POST as create } from "@/app/api/v1/orders/route";
import { POST as command } from "@/app/api/v1/orders/[id]/route";
import { GET as times } from "@/app/api/v1/times/route";
import { as, bookReady, ORG, svc, TERRITORY, U, uniq } from "./_flows";

/** B127-B134 through the real services, the worker and the merchant API, in the order a pilot day would use them. */
vi.stubEnv("AUTH_SITE_URL", "https://app.test");
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const sql = async <T = Record<string, unknown>>(t: string, p: unknown[] = []) => (await admin.query(t, p)).rows as T[];
const SWITCHES = ["route_additions", "time_pricing", "live_progress", "pickup_readiness", "merchant_signup", "intake_limits", "merchant_api", "delivery_promise"];
const flip = (k: string, on: boolean) => as(U.hq)((q) => q("select public.set_switch($1, $2, 'integration test')", [k, on]));
const order = async (id: string) => (await sql<{ status: string; route: string | null; price: number }>("select status, route_id::text route, quoted_price_cents price from public.delivery_orders where id = $1", [id]))[0]!;
afterAll(async () => { for (const k of SWITCHES) await sql("update app_private.settings set value = 'false' where key = $1", [`switch:${k}`]); await admin.end(); await closePool(); });

describe("B127 + B129 + B131 + B132: one route from a late joiner to a breakdown", () => {
  let route = "", first = "", joined = "", courier = "", other = "", pay = 0, second = "";
  it("asks the courier before an order joins, and changes nothing until they say yes", async () => {
    first = await bookReady(ORG.alamo, U.alamo, uniq("M-A")); const beside = await bookReady(ORG.alamo, U.alamo, uniq("M-A2"), [29.4640, -98.4610]);   // one short trip alone earns too little
    const r = await withService(U.ops, (q) => planCapacityAwareTerritory(q, TERRITORY)); expect(r).toMatchObject({ offered: 1 });
    route = (await order(first)).route!; expect((await order(beside)).route).toBe(route);
    const [offer] = await svc<{ id: string; c: string }>("select id::text, courier_user_id::text c from public.route_offers where route_id = $1 and status = 'open'", [route]); courier = offer!.c; other = courier === U.eve ? U.ezra : U.eve;
    await as(courier)((q) => q("select public.accept_offer($1)", [offer!.id]));
    await sql("update public.routes set planned_start = now() + interval '40 minutes' where id = $1", [route]);
    await sql("update public.route_stops set planned_eta = now() + interval '40 minutes' + seq * interval '12 minutes' where route_id = $1", [route]);
    pay = (await sql<{ p: number }>("select courier_pay_cents p from public.routes where id = $1", [route]))[0]!.p;

    joined = await bookReady(ORG.alamo, U.alamo, uniq("M-B"), [29.4655, -98.4605]);
    expect((await withService(U.ops, (q) => planCapacityAwareTerritory(q, TERRITORY))).asked ?? 0).toBe(0);      // off: as today
    const own = (await order(joined)).route; if (own) await as(U.ops)((q) => q("select public.cancel_route($1, 'integration test')", [own])).catch(async () => { await sql("select 1"); });
  });

  it("with the switch on: one request, more pay, a yes moves it over", async () => {
    await flip("route_additions", true);
    if ((await order(joined)).route) joined = await bookReady(ORG.alamo, U.alamo, uniq("M-C"), [29.4655, -98.4605]);
    const r = await withService(U.ops, (q) => planCapacityAwareTerritory(q, TERRITORY)); expect(r.asked).toBe(1);
    const [a] = await sql<{ id: string; old: number; new: number; courier: string; order: string }>("select id::text, old_pay_cents old, new_pay_cents new, courier_user_id::text courier, order_id::text \"order\" from public.route_additions where route_id = $1 and status = 'open'", [route]);
    expect(a).toMatchObject({ courier, order: joined, old: pay }); expect(a!.new).toBeGreaterThan(pay); expect((await order(joined)).route).toBeNull();
    await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 3600e3))); expect((await order(joined)).route).toBeNull();   // nobody else plans it meanwhile
    expect((await as(other)((q) => q<{ s: object | null }>("select public.addition_stops($1) s", [a!.id])))[0]!.s).toBeNull();
    expect((await as(courier)((q) => q<{ s: string }>("select public.answer_route_addition($1, true) s", [a!.id])))[0]!.s).toBe("accepted");
    expect(await order(joined)).toMatchObject({ status: "assigned", route });
    const [now] = await sql<{ p: number; n: number }>("select courier_pay_cents p, (select count(*)::int from public.route_stops where route_id = r.id) n from public.routes r where id = $1", [route]); expect(now).toEqual({ p: a!.new, n: 6 }); pay = now!.p;
  });

  it("a pickup delay moves the arrival times, and the recipient sees them once the parcel is on board", async () => {
    await flip("live_progress", true); await flip("pickup_readiness", true);
    await as(courier)((q) => q("select public.transition_order($1, 'arrived_pickup')", [first]));
    const eta = async () => (await sql<{ e: Date | null }>("select expected_at e from public.route_stops where route_id = $1 and order_id = $2 and kind = 'dropoff'", [route, first]))[0]!.e;
    const before = await eta(); expect(before).not.toBeNull();
    await as(U.alamo)((q) => q("select public.set_pickup_ready($1, 60, 'oven is late')", [first]));
    expect((await eta())!.getTime()).toBeGreaterThan(before!.getTime() + 20 * 60e3);
    await as(U.alamo)((q) => q("select public.set_pickup_ready($1, 0, null)", [first]));
    await as(courier)(async (q) => { await q("select public.record_custody_event($1, 'pickup_scan', $2, null, null, '{}', null, null, now())", [first, uniq("m-scan")]); await q("select public.transition_order($1, 'picked_up')", [first]); await q("select public.transition_order($1, 'in_transit')", [first]);
      await q("select public.share_position($1, 29.43, -98.48)", [route]); });
    const [{ token }] = await as(U.alamo)((q) => q<{ token: string }>("select public.create_tracking_link($1) token", [first])) as [{ token: string }];
    const [{ t }] = await withAnon((q) => q<{ t: { arrival: { at: string; stops_before: number } | null } }>("select public.get_tracking($1) t", [token])) as [{ t: { arrival: { at: string; stops_before: number } | null } }];
    expect(t.arrival).not.toBeNull(); expect(JSON.stringify(t)).not.toContain("29.43");
  });

  it("the courier breaks down: the parcel on board goes to another courier, the other order back to the list", async () => {
    const [{ r }] = await as(courier)((q) => q<{ r: { new_route: string; held: number; sent_back: number; paid_cents: number } }>("select public.rescue_route($1, 'flat tyre', $2) r", [route, JSON.stringify({ lat: 29.44, lng: -98.475 })])) as [{ r: { new_route: string; held: number; sent_back: number; paid_cents: number } }];
    expect(r).toMatchObject({ held: 1, sent_back: 2 }); expect(r.paid_cents).toBeGreaterThan(0); expect(r.paid_cents).toBeLessThanOrEqual(pay); second = r.new_route;
    expect((await sql("select 1 from public.courier_positions where courier_user_id = $1", [courier]))).toEqual([]);     // the place they shared is gone
    expect(await order(joined)).toMatchObject({ status: "ready_for_pickup", route: null }); expect(await order(first)).toMatchObject({ status: "planned", route: second });
    expect(await keepOfferingRescues()).toMatchObject({ waiting: 1 });
    const offers = await sql<{ id: string; c: string }>("select id::text, courier_user_id::text c from public.route_offers where route_id = $1 and status = 'open'", [second]);
    expect(offers.map((o) => o.c)).toContain(other); expect(offers.map((o) => o.c)).not.toContain(courier);
    await as(other)((q) => q("select public.accept_offer($1)", [offers.find((o) => o.c === other)!.id]));
    expect((await as(courier)((q) => q<{ giving: boolean; taken: boolean }>("select giving, taken from public.my_handovers()")))).toEqual([{ giving: true, taken: true }]);
    await as(other)((q) => q("select public.transition_order($1, 'arrived_pickup')", [first]));
    await expect(as(other)((q) => q("select public.transition_order($1, 'picked_up')", [first]))).rejects.toThrow();       // the first courier's scan does not count for the second
    await as(other)(async (q) => { await q("select public.record_custody_event($1, 'pickup_scan', $2, null, null, '{}', null, null, now())", [first, uniq("m-scan")]);
      for (const s of ["picked_up", "in_transit", "arrived_dropoff"]) await q("select public.transition_order($1, $2)", [first, s]);
      await q("select public.record_custody_event($1, 'delivery_photo', $2, $3, $4, '{}', null, null, now())", [first, uniq("m-photo"), "e".repeat(64), `evidence/${ORG.alamo}/${first}/delivery.jpg`]); await q("select public.transition_order($1, 'delivered')", [first]); });
    expect((await sql<{ s: string }>("select status s from public.route_rescues where new_route_id = $1", [second]))[0]!.s).toBe("handed_over");
    expect((await withService(U.ops, (q) => offerRescue(q, second)).catch(() => 0))).toBe(0);                              // nothing left to offer
    for (const k of ["route_additions", "live_progress", "pickup_readiness"]) await flip(k, false);
  }, 30_000);
});

describe("B128 through a merchant's own system", () => {
  it("shows what a time does to the price, and prices again after a move", async () => {
    await flip("merchant_api", true); await flip("time_pricing", true);
    const key = (await as(U.alamoOwner)((q) => q<{ k: string }>("select public.create_api_key($1, 'shop m') k", [ORG.alamo])))[0]!.k;
    const api = (method: string, path: string, body?: unknown) => new NextRequest(`http://local${path}`, { method, headers: { authorization: `Bearer ${key}`, "x-forwarded-for": "203.0.113.77" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const at = (h: number) => new Date(Math.ceil(Date.now() / 3600e3) * 3600e3 + 48 * 3600e3 + h * 3600e3).toISOString();
    type B = { order: { id: string; status: string; price_cents: number }; times: { price_change_percent: number }[]; warnings: object[] };
    const made = await (await create(api("POST", "/api/v1/orders", { reference: uniq("M-T"), pickup: { address: "1100 S Alamo St, San Antonio, TX", zip: "78210", lat: 29.4106, lng: -98.4936 },
      dropoff: { address: "6000 Broadway, San Antonio, TX", zip: "78209", lat: 29.476, lng: -98.46, name: "Ana", phone: "+12105550123" }, packages: 1, window: { start: at(0), end: at(5) } }))).json() as B;
    expect(made.order.status).toBe("quoted");
    const send = async (body: object) => (await command(api("POST", `/api/v1/orders/${made.order.id}`, body), { params: Promise.resolve({ id: made.order.id }) })).json() as Promise<B>;
    const moved = await send({ action: "move", start: at(0), end: at(1) });
    expect(moved.order.status).toBe("quoted"); expect(moved.order.price_cents).toBeGreaterThan(made.order.price_cents);       // dearer, and not booked until they say so
    expect((await send({ action: "confirm", up_to_cents: 5000 })).order).toMatchObject({ status: "confirmed", price_cents: moved.order.price_cents });
    await sql("delete from public.courier_availability where courier_user_id = $1", [U.ezra]);                                  // the seeded shift (now + 13 h) reaches into tomorrow's when this runs in the evening
    await flip("delivery_promise", true); await sql("insert into public.courier_availability (courier_user_id, during) select $1, tstzrange(d + interval '8 hours', d + interval '20 hours') from (select (((now() at time zone 'America/Chicago')::date + 1)::timestamp at time zone 'America/Chicago') d) x", [U.ezra]);
    const t = (await (await times(api("GET", "/api/v1/times"))).json()) as B; expect(t.times.length).toBeGreaterThan(0); for (const x of t.times) expect(x.price_change_percent).toBeTypeOf("number");
    await flip("pickup_readiness", true); await send({ action: "pickup", ready_in_minutes: 25 });
    expect(await sql("select 1 from public.pickup_readiness where order_id = $1", [made.order.id])).toHaveLength(1);
    for (const k of ["merchant_api", "time_pricing", "pickup_readiness", "delivery_promise"]) await flip(k, false);
  }, 30_000);
});

describe("B133 + B134: a new merchant, and a day that protects itself", () => {
  it("an application becomes an account only when a person approves it", async () => {
    const email = `${uniq("owner")}@bakery.test`, body = { business_name: "North Side Bakery", contact_name: "Nia", contact_email: email, contact_phone: "+12105550140", postal_code: "78209", category: "bakery", est_daily_orders: 6, pickup_address: "5000 Broadway", consent_to_contact: true };
    await expect(withAnon((q) => q("select public.submit_merchant_application($1)", [JSON.stringify(body)]))).rejects.toThrow();    // closed
    await flip("merchant_signup", true);
    await withAnon((q) => q("select public.submit_merchant_application($1)", [JSON.stringify(body)]));
    const [a] = await sql<{ id: string }>("select a.id::text from public.merchant_applications a join public.merchant_prospects p on p.id = a.prospect_id where p.contact_email = $1", [email]);
    await expect(as(U.alamoOwner)((q) => q("select public.decide_application($1, true, 'I approve myself')", [a!.id]))).rejects.toThrow();
    const [{ r }] = await as(U.hq)((q) => q<{ r: { organization_id: string; invitation_token: string } }>("select public.decide_application($1, true, 'called them, permit seen') r", [a!.id])) as [{ r: { organization_id: string; invitation_token: string } }];
    expect(r.invitation_token).toMatch(/^[0-9a-f]{64}$/); expect(await sql("select kind from public.organizations where id = $1", [r.organization_id])).toEqual([{ kind: "merchant" }]);
    await flip("merchant_signup", false);
  });

  it("the worker pauses new orders over the limit and opens them again, and never undoes a person's pause", async () => {
    const limits = (waiting: number) => as(U.hq)((q) => q("select public.set_intake_limits($1, 'integration test')", [JSON.stringify({ max_orders_per_day: 1000, max_waiting: waiting, max_late: 100 })]));
    const intake = async () => (await as(U.hq)((q) => q<{ s: { intake: { active: boolean } } }>("select public.pilot_status() s")))[0]!.s.intake.active;
    await sql("update public.ops_alerts set status = 'resolved', resolved_at = now() where severity = 'critical' and status <> 'resolved'").catch(() => {});
    const ids = [await bookReady(ORG.alamo, U.alamo, uniq("M-W")), await bookReady(ORG.alamo, U.alamo, uniq("M-W"))]; expect(ids).toHaveLength(2);
    await limits(1); await flip("intake_limits", true); await tick("itest-m"); expect(await intake()).toBe(true);
    const draft = (await as(U.alamo)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ORG.alamo, JSON.stringify({ pickup_address: "1 A St, San Antonio, TX", pickup_postal_code: "78210", pickup_lat: 29.41, pickup_lng: -98.49, dropoff_address: "2 B St, San Antonio, TX", dropoff_postal_code: "78209", dropoff_lat: 29.465, dropoff_lng: -98.46,
      recipient_name: "R", recipient_phone: "210-555-0100", package_count: 1, weight_grams: 900 }), uniq("m-paused")])).then(async (x) => { await withService(U.ops, (q) => quoteDraftOrder(q, x[0]!.id)); return as(U.alamo)((q) => q("select public.transition_order($1, 'confirmed')", [x[0]!.id])); }).then(() => "booked", (e: Error) => e.message));
    expect(draft).toContain("new orders are paused");
    await flip("intake_limits", false); await tick("itest-m"); expect(await intake()).toBe(false);                     // switched off: its own pause ends
    await as(U.hq)((q) => q("select public.decide_pilot_day(false, 'storm warning for the whole day')")); expect(await intake()).toBe(true);
    await flip("intake_limits", true); await limits(200); await tick("itest-m"); expect(await intake()).toBe(true);    // a person's no-go stays
    await as(U.hq)((q) => q("select public.decide_pilot_day(true, 'the storm went north, two couriers ready')")); expect(await intake()).toBe(false); await flip("intake_limits", false);
  }, 30_000);
});

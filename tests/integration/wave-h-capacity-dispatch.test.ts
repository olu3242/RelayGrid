import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { closePool, withService } from "@/server/db";
import { tick } from "@/server/worker";
import { planCapacityAwareTerritory } from "@/server/services/capacity-dispatch";
import { as, bookReady, svc, TERRITORY, U, ORG, uniq } from "./_flows";

/**
 * B73: event-driven, capacity-aware dispatch through its real entry points. A merchant releases an order (transition_order);
 * the database trigger records a replan request; the worker tick (not a handler call) claims it, plans for free couriers,
 * holds each route for its courier and offers it to that courier only. Declining releases the hold and replans. Fixtures set
 * prerequisites only: the dispatch mode setting (configuration) and, for the race test, nothing at all.
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const mode = (m: "auto" | "off") => admin.query("update app_private.settings set value = to_jsonb($1::text) where key = 'capacity_dispatch_mode'", [m]);
const routeOf = async (order: string) => (await svc<{ r: string | null; status: string }>("select route_id::text r, status from public.delivery_orders where id = $1", [order]))[0]!;
const openOffers = async (route: string) => (await svc<{ id: string; courier: string }>(
  "select id::text, courier_user_id::text courier from public.route_offers where route_id = $1 and status = 'open'", [route]));
const activeHolds = async () => (await svc<{ route: string; courier: string }>(
  "select route_id::text route, courier_user_id::text courier from public.dispatch_holds where status = 'active' and expires_at > now()"));

afterAll(async () => { await mode("off"); await admin.end(); await closePool(); });

describe("B73 capacity-aware dispatch: event -> replan request -> worker -> held offer", () => {
  it("is off by default: a ready order queues a visible request that the worker leaves alone", async () => {
    const id = await bookReady(ORG.alamo, U.alamo, uniq("B73-OFF"));
    const [req] = (await admin.query<{ status: string; reasons: string[] }>("select status, reasons from public.replan_requests where territory_id = $1 and status = 'pending'", [TERRITORY])).rows;
    expect(req?.reasons).toContain("order_ready");
    await tick("itest-b73");
    expect((await routeOf(id)).r).toBeNull();
    expect((await admin.query("select 1 from public.replan_requests where territory_id = $1 and status = 'pending'", [TERRITORY])).rowCount).toBe(1);
  });

  let autoOrder = "";
  it("in auto mode the worker plans for a free courier, holds the route for them and offers it to them only", async () => {
    await admin.query("update app_private.settings set value = value || '{\"from\":\"00:00\",\"until\":\"23:59\"}' where key = 'dispatch_limits'");   // its hours (07:00-20:00) are tested in wave-k; this must pass at night too
    await mode("auto");
    const id = autoOrder = await bookReady(ORG.alamo, U.alamo, uniq("B73-AUTO"));
    await tick("itest-b73");
    const { r: route, status } = await routeOf(id);
    expect(route).not.toBeNull();
    expect(["planned", "offered"]).toContain(status);
    const [plan] = await svc<{ engine: string; held: string }>("select plan->>'engine' engine, plan->>'held_courier' held from public.routes where id = $1", [route]);
    expect(plan!.engine).toBe("capacity");
    const offers = await openOffers(route!);
    expect(offers).toHaveLength(1);
    expect(offers[0]!.courier).toBe(plan!.held);
    expect((await activeHolds()).filter((h) => h.route === route)).toEqual([{ route, courier: plan!.held }]);
    const [done] = (await admin.query<{ status: string; result: { created: number; offered: number; reasons: string[] } }>(
      "select status, result from public.replan_requests where territory_id = $1 order by completed_at desc nulls last limit 1", [TERRITORY])).rows;
    expect(done!.status).toBe("done");
    expect(done!.result.offered).toBeGreaterThanOrEqual(1);
    expect(done!.result.reasons).toContain("order_ready");
  });

  it("a decline releases the hold without penalty, requests a replan, and the next tick re-offers the order", async () => {
    const id = autoOrder;
    const first = (await routeOf(id)).r!;
    const [offer] = await openOffers(first);
    await as(offer!.courier)((q) => q("select public.reject_offer($1, 'not this one')", [offer!.id]));
    expect((await activeHolds()).some((h) => h.route === first)).toBe(false);
    const [req] = (await admin.query<{ reasons: string[] }>("select reasons from public.replan_requests where territory_id = $1 and status = 'pending'", [TERRITORY])).rows;
    expect(req!.reasons).toContain("offer_declined");
    await tick("itest-b73");
    const again = (await routeOf(id)).r!;
    expect(again).not.toBe(first);                                                     // released and replanned, not stranded
    expect(await openOffers(again)).toHaveLength(1);
  });

  it("two planners racing cannot hold one courier twice or offer one route to two couriers", async () => {
    await mode("off");
    for (let i = 0; i < 4; i++) await bookReady(ORG.alamo, U.alamo, uniq(`B73-RACE-${i}`));
    const runs = await Promise.allSettled([1, 2].map(() => withService(U.ops, (q) => planCapacityAwareTerritory(q, TERRITORY))));
    expect(runs.some((r) => r.status === "fulfilled")).toBe(true);
    const holds = await activeHolds();
    expect(new Set(holds.map((h) => h.courier)).size).toBe(holds.length);
    expect(new Set(holds.map((h) => h.route)).size).toBe(holds.length);
    const perRoute = await svc<{ n: number }>("select count(*)::int n from public.route_offers where status = 'open' group by route_id having count(*) > 1");
    expect(perRoute).toHaveLength(0);
    const perCourier = await svc<{ n: number }>("select count(*)::int n from public.route_offers o join public.routes r on r.id = o.route_id where o.status = 'open' and r.plan->>'engine' = 'capacity' group by o.courier_user_id having count(*) > 1");
    expect(perCourier).toHaveLength(0);
  });
});

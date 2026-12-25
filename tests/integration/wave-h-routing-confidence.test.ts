import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { closePool, withService } from "@/server/db";
import { ApproximateRouting, type RoutingProvider } from "@/server/adapters/routing";
import { dispatchRoute, planTerritory } from "@/server/services/operations";
import { as, bookReady, svc, TERRITORY, U, ORG, uniq } from "./_flows";

/**
 * B75 (L2/L28): the routing-confidence gate through the real dispatch entry point. Planning records the route quality
 * from the injected provider (the only fixture: which routing adapter answers); dispatchRoute then either refreshes a
 * stale estimate and offers, or holds the route and reports it. Nothing downstream is inserted by the test.
 */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
afterAll(async () => { await admin.end(); await closePool(); });

const approx = new ApproximateRouting(13000);
const staleProvider: RoutingProvider = { id: "approx:stale", route: async (p, at) => ({ ...(await approx.route(p, at)), computedAt: new Date(Date.now() - 5 * 3600_000).toISOString() }) };
const downProvider: RoutingProvider = { id: "osrm:down", route: async () => ({ distanceMiles: null, durationMinutes: null, source: "osrm:down", computedAt: new Date().toISOString(),
  distanceQuality: "UNAVAILABLE", durationQuality: "UNAVAILABLE", providerStatus: "timeout", uncertaintyPct: 100, fallbackReason: "provider timeout", period: "off_peak" }) };

async function planWith(routing: RoutingProvider, ref: string) {
  const id = await bookReady(ORG.alamo, U.alamo, uniq(ref));
  await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 60 * 60000), { routing }));
  const [row] = await svc<{ r: string }>("select route_id::text r from public.delivery_orders where id = $1", [id]);
  expect(row?.r).toBeTruthy();
  return row!.r;
}

describe("B75 routing confidence: dispatch holds routes whose pay basis cannot be protected", () => {
  it("a stale estimate is re-measured once with the configured adapter, then offered", async () => {
    const route = await planWith(staleProvider, "B75-STALE");
    const before = await svc<{ c: { status: string; stale: boolean } }>("select public.routing_confidence($1) c", [route]);
    expect(before[0]!.c).toMatchObject({ status: "hold", stale: true });
    const miles0 = (await svc<{ m: string }>("select total_miles::text m from public.routes where id = $1", [route]))[0]!.m;
    const r = await withService(U.ops, (q) => dispatchRoute(q, route, 2, 10, { routing: approx }));
    expect(r.routingConfidence).toMatchObject({ status: "ok", refreshed: true, quality: "APPROXIMATE", uncertainty_pct: 25 });
    expect(r.economics?.status).toBe("approved");
    expect(r.offers.length).toBeGreaterThan(0);
    const miles1 = (await svc<{ m: string }>("select total_miles::text m from public.routes where id = $1", [route]))[0]!.m;
    expect(Number(miles1)).toBeGreaterThanOrEqual(Number(miles0)); // the refresh never lowered the pay basis
    // leave no open offers behind for later suites
    for (const o of r.offers) await as(o.courier)((q) => q("select public.reject_offer($1, 'b75 test cleanup')", [o.offerId]));
  });

  it("an UNAVAILABLE estimate holds the route: no offer, the hold is audited and emitted once, the route stays planned", async () => {
    const route = await planWith(downProvider, "B75-DOWN");
    const r = await withService(U.ops, (q) => dispatchRoute(q, route, 2, 10, { routing: downProvider }));
    expect(r.routingConfidence.status).toBe("hold");
    expect(r.routingConfidence.reasons).toContain("distance unavailable: the pay basis cannot be protected");
    expect(r.offers).toHaveLength(0);
    expect((await svc("select 1 from public.route_offers where route_id = $1", [route])).length).toBe(0);
    expect((await svc<{ status: string }>("select status from public.routes where id = $1", [route]))[0]!.status).toBe("planned");
    await withService(U.ops, (q) => dispatchRoute(q, route, 2, 10, { routing: downProvider })); // a second attempt is deduplicated
    expect((await admin.query("select 1 from app_private.outbox where topic = 'route.routing_hold' and aggregate_id = $1", [route])).rowCount).toBe(1);
    expect((await admin.query("select 1 from public.audit_events where action = 'route.routing_hold' and entity_id = $1", [route])).rowCount).toBe(1);
    await withService(U.ops, (q) => q("select public.cancel_route_plan($1, 'b75 test cleanup')", [route]));
  });
});

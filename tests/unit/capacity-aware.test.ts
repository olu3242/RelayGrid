import { describe, expect, it } from "vitest";
import { ApproximateTravel } from "@/domains/geo";
import { CAPACITY_DEFAULT, DENSITY_DEFAULT, planCapacityAware, type CourierState, type PendingOrder } from "@/domains/dispatch/capacity-aware";
import { compareDispatch, BENCHMARK_DEFAULT } from "@/domains/simulation/dispatch-benchmark";

const travel = new ApproximateTravel(13000, 22);
const NOW = new Date("2027-01-04T16:00:00Z");
const min = (m: number) => new Date(NOW.getTime() + m * 60000);
const DT = { lat: 29.426, lng: -98.4861 };
const near = (dLat: number, dLng = 0) => ({ lat: DT.lat + dLat, lng: DT.lng + dLng });
const order = (id: string, o: Partial<PendingOrder> = {}): PendingOrder => ({
  id, merchantId: "m1", pickup: DT, dropoff: near(0.03, 0.02), packages: 1, weightGrams: 1000, revenueCents: 1500,
  readyAt: NOW, createdAt: min(-10), windowEnd: min(120), ...o,
});
const courier = (id: string, o: Partial<CourierState> = {}): CourierState => ({
  id, at: near(0.01), freeAt: NOW, shiftEnd: min(480), capacityParcels: 8, maxWeightGrams: 40000, ...o,
});
const cfg = { ...CAPACITY_DEFAULT, now: NOW };

describe("B73 capacity-aware planner", () => {
  it("never creates more routes than there are free couriers, and reserves each route to one courier", () => {
    const orders = Array.from({ length: 12 }, (_, i) => order(`o${i}`, { dropoff: near(0.05 * ((i % 4) + 1), (i % 3) * 0.04 - 0.04) }));
    const p = planCapacityAware(orders, [courier("k1"), courier("k2")], [], cfg, travel);
    expect(p.routes.length).toBeLessThanOrEqual(2);
    expect(new Set(p.routes.map((r) => r.courierId)).size).toBe(p.routes.length);
    const planned = p.routes.flatMap((r) => r.orderIds);
    expect(new Set(planned).size).toBe(planned.length);                                  // no order twice
    expect(planned.length + p.carried.length + p.insertions.length).toBe(orders.length);  // every order in exactly one bucket
    for (const r of p.routes) expect(r.plan.feasible).toBe(true);
  });

  it("carries orders with a reason when no courier is free inside the window", () => {
    const p = planCapacityAware([order("o1")], [courier("k1", { freeAt: min(120) })], [], cfg, travel);
    expect(p.routes).toHaveLength(0);
    expect(p.carried).toEqual([{ orderId: "o1", reason: "no_free_courier" }]);
  });

  it("does not plan orders the merchant will not have ready inside the rolling window", () => {
    const p = planCapacityAware([order("later", { readyAt: min(180), windowEnd: min(300) })], [courier("k1")], [], cfg, travel);
    expect(p.carried).toEqual([{ orderId: "later", reason: "not_ready_in_window" }]);
  });

  it("synchronizes departure with merchant readiness instead of making the courier wait", () => {
    const p = planCapacityAware([order("o1", { readyAt: min(40), windowEnd: min(160) })], [courier("k1")], [], cfg, travel);
    expect(p.routes).toHaveLength(1);
    const pickup = p.routes[0]!.plan.stops[0]!;
    expect(pickup.waitMinutes).toBeLessThanOrEqual(CAPACITY_DEFAULT.maxWaitMinutes);
    expect(p.routes[0]!.start.getTime()).toBeGreaterThan(NOW.getTime());
  });

  it("uses the courier's predicted position after the current route (backhaul): the nearer order seeds", () => {
    const far = order("far", { pickup: near(0.12), dropoff: near(0.15) });
    const close = order("close", { pickup: near(-0.1), dropoff: near(-0.13) });
    const p = planCapacityAware([far, close], [courier("k1", { at: near(-0.1) })], [], { ...cfg, compatibilityMiles: 1 }, travel);
    expect(p.routes[0]!.orderIds[0]).toBe("close");
  });

  it("seeds aging orders first (starvation prevention) and escalates those it cannot plan", () => {
    const old = order("old", { createdAt: min(-200), pickup: near(0.08), dropoff: near(0.1), windowEnd: min(240) });
    const fresh = order("fresh", { windowEnd: min(90) });
    const p = planCapacityAware([fresh, old], [courier("k1", { at: DT })], [], { ...cfg, compatibilityMiles: 0.5 }, travel);
    expect(p.routes[0]!.orderIds[0]).toBe("old");
    const none = planCapacityAware([old], [], [], cfg, travel);
    expect(none.escalations).toEqual([{ orderId: "old", ageMinutes: 200, reason: "aging" }]);
  });

  it("plans an order whose window can no longer be met for earliest delivery and escalates it", () => {
    const p = planCapacityAware([order("late", { windowEnd: min(-5) })], [courier("k1")], [], cfg, travel);
    expect(p.routes[0]!.orderIds).toEqual(["late"]);
    expect(p.escalations[0]).toMatchObject({ orderId: "late", reason: "window_missed" });
  });

  it("inserts a compatible order into a route that has not started before opening a new one", () => {
    const a = order("a");
    const route = { id: "r1", start: NOW, startAt: near(0.01), visits: [{ orderId: "a", kind: "pickup" as const }, { orderId: "a", kind: "dropoff" as const }],
      orders: [a], capacityParcels: 8, maxWeightGrams: 40000 };
    const p = planCapacityAware([order("b", { dropoff: near(0.032, 0.021) })], [courier("k1")], [route], cfg, travel);
    expect(p.insertions.map((x) => [x.routeId, x.orderId])).toEqual([["r1", "b"]]);
    expect(p.routes).toHaveLength(0);
  });

  it("respects capacity: a full vehicle does not take more parcels", () => {
    const orders = [order("big1", { packages: 5 }), order("big2", { packages: 5, dropoff: near(0.031, 0.02) })];
    const p = planCapacityAware(orders, [courier("k1", { capacityParcels: 6 })], [], cfg, travel);
    expect(p.routes[0]!.orderIds).toHaveLength(1);
  });

  it("lets the caller's economics gate refuse a route; the courier stays unreserved", () => {
    const p = planCapacityAware([order("o1")], [courier("k1")], [], cfg, travel, () => false);
    expect(p.routes).toHaveLength(0);
    expect(p.carried[0]!.reason).toBe("earns_too_little_for_now");   // B117: the reason is named
  });

  it("is deterministic", () => {
    const orders = Array.from({ length: 8 }, (_, i) => order(`o${i}`, { dropoff: near(0.02 * i, 0.01 * i) }));
    const a = planCapacityAware(orders, [courier("k1"), courier("k2", { at: near(-0.05) })], [], cfg, travel);
    const b = planCapacityAware([...orders].reverse(), [courier("k2", { at: near(-0.05) }), courier("k1")], [], cfg, travel);
    expect(b.routes.map((r) => [r.courierId, r.orderIds])).toEqual(a.routes.map((r) => [r.courierId, r.orderIds]));
  });
});

describe("B73 benchmark (identical demand, both engines)", () => {
  it("accounts for every demanded order and keeps pay at or above the floor in both engines", () => {
    const r = compareDispatch({ ...BENCHMARK_DEFAULT, days: 2, ordersPerDay: 30, couriers: 3 });
    for (const e of [r.wave, r.capacity]) {
      const o = e.orders;
      expect(o.completed + o.delayed + o.unserved + o.rejected + o.outsideBoundary).toBe(o.demanded);
      expect(e.courier.minPayOverFloorCents).toBeGreaterThanOrEqual(0);
    }
    expect(r.distanceQuality).toBe("APPROXIMATE");
  }, 60000);
});

describe("B109 fuller routes", () => {
  const dense = { ...cfg, density: DENSITY_DEFAULT };
  it("lets a lone order wait while it can still arrive on time, and sends it when it no longer can", () => {
    const wait = planCapacityAware([order("o1")], [courier("k1")], [], dense, travel);
    expect(wait.routes).toHaveLength(0); expect(wait.carried).toEqual([{ orderId: "o1", reason: "waiting_to_combine" }]);
    const off = planCapacityAware([order("o1")], [courier("k1")], [], cfg, travel);                            // off: as before
    expect(off.routes).toHaveLength(1);
    const arrives = off.routes[0]!.plan.stops.at(-1)!.eta.getTime();
    const end = (slack: number) => order("o1", { windowEnd: new Date(arrives + slack * 60000) });
    expect(planCapacityAware([end(DENSITY_DEFAULT.slackMinutes + 5)], [courier("k1")], [], dense, travel).routes).toHaveLength(0);
    expect(planCapacityAware([end(DENSITY_DEFAULT.slackMinutes - 5)], [courier("k1")], [], dense, travel).routes).toHaveLength(1);
  });
  it("sends two orders that go the same way together, each inside its window", () => {
    const p = planCapacityAware([order("o1"), order("o2", { dropoff: near(0.032, 0.022) })], [courier("k1"), courier("k2")], [], dense, travel);
    expect(p.routes).toHaveLength(1); expect([...p.routes[0]!.orderIds].sort()).toEqual(["o1", "o2"]); expect(p.routes[0]!.plan.feasible).toBe(true);
  });
  it("keeps every order in exactly one place", () => {
    const orders = Array.from({ length: 10 }, (_, i) => order(`o${i}`, { dropoff: near(0.05 * ((i % 4) + 1), (i % 3) * 0.04 - 0.04), windowEnd: min(40 + i * 15) }));
    const p = planCapacityAware(orders, [courier("k1"), courier("k2"), courier("k3")], [], dense, travel);
    expect([...p.routes.flatMap((r) => r.orderIds), ...p.carried.map((c) => c.orderId)].sort()).toEqual(orders.map((o) => o.id).sort());
  });
});

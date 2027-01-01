import { describe, expect, it } from "vitest";
import map from "@/domains/simulation/break-even-map.json";
import { meetsBoth } from "@/domains/simulation/break-even";
import { PILOT_COMPENSATION as comp, PILOT_PRICING as pricing } from "@/domains/pricing/policy";
import { quoteOrder, type QuoteInput } from "@/domains/pricing/engine";
import { samplePrices } from "@/domains/pricing/samples";
import { priceWords } from "@/app/_ui/times";

const order = (miles: number, time?: QuoteInput["time"]) => quoteOrder({ loadedMiles: miles, extraStops: 0, packageCount: 1, weightGrams: 1000, serviceLevel: "standard", distanceSource: "approximate", time }, pricing, comp);

describe("B126 break-even map", () => {
  it("covers every setting once, and both courier pays", () => {
    expect(map.cells).toHaveLength(2 * 3 * map.orders.length * map.couriers.length);
    expect(new Set(map.cells.map((c) => [c.policy, c.offer, c.orders, c.couriers].join())).size).toBe(map.cells.length);
  });
  it("counts a setting only when both targets hold", () => {
    expect(meetsBoth({ late_pct: 5, after_fixed_per_day_cents: 0 })).toBe(true); expect(meetsBoth({ late_pct: 5.1, after_fixed_per_day_cents: 900 })).toBe(false); expect(meetsBoth({ late_pct: 0, after_fixed_per_day_cents: -1 })).toBe(false);
  });
});

describe("B128 price by time", () => {
  it("adds and takes off in one visible line, and courier pay never moves with it", () => {
    const base = order(8), less = order(8, { label: "Wide delivery time", bps: -1000 }), more = order(8, { label: "Tight delivery time", bps: 1500 });
    expect(less.price_cents).toBeLessThan(base.price_cents); expect(more.price_cents).toBeGreaterThan(base.price_cents);
    expect(less.courier_pay_cents).toBe(base.courier_pay_cents); expect(more.courier_pay_cents).toBe(base.courier_pay_cents);
    expect(less.breakdown.price.find((l) => l.code === "time")!.cents).toBeLessThan(0); expect(base.breakdown.price.some((l) => l.code === "time")).toBe(false);
    for (const q of [base, less, more]) expect(q.breakdown.price.reduce((a, l) => a + l.cents, 0)).toBe(q.price_cents);
  });
  it("never gives a discount that the order on its own cannot pay for", () => {
    for (const miles of [0.5, 1, 2, 4, 8, 15, 30]) for (const bps of [-500, -1000, -3000]) {
      const b = order(miles), q = order(miles, { label: "Wide delivery time", bps });
      expect(q.price_cents).toBeLessThanOrEqual(b.price_cents);
      if (b.economically_viable) expect({ miles, bps, ok: q.economically_viable }).toEqual({ miles, bps, ok: true });
    }
  });
  it("says what a time does to the price before it is booked", () => {
    expect(priceWords({ kind: "wide", bps: -1000 } as never)).toMatch(/up to 10% less/); expect(priceWords({ kind: "tight", bps: 1500 } as never)).toMatch(/15% more/); expect(priceWords({ kind: null, bps: 0 } as never)).toBe("");
  });
});

it("B133 sample prices are what the same order is charged", () => {
  const s = samplePrices(pricing, comp); expect(s.map((x) => x.miles)).toEqual([2, 4, 6, 10]);
  for (const x of s) expect(x.cents).toBe(order(x.miles).price_cents);
});

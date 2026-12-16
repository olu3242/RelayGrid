import { describe, expect, it } from "vitest";
import { PILOT_COMPENSATION, PILOT_PRICING } from "@/domains/pricing/policy";
import { quoteOrder } from "@/domains/pricing/engine";
import { ASSESSMENT_BANDS_MILES, assessProspectPricing, followupDraft, PIPELINE_STAGES } from "@/domains/commercial/pipeline";

describe("B67 prospect pricing assessment", () => {
  const a = assessProspectPricing({ estDailyOrders: 6, category: "bakery" }, PILOT_PRICING, PILOT_COMPENSATION);

  it("prices every band with the engine (standalone and a 3-order batch) and labels distances as planning bands", () => {
    expect(a.bands).toHaveLength(ASSESSMENT_BANDS_MILES.length * 2);
    expect(a.distanceBasis).toBe("planning_band");
    for (const b of a.bands) {
      const q = quoteOrder({ loadedMiles: b.loadedMiles, extraStops: 0, packageCount: 1, serviceLevel: "scheduled", batchSize: b.batchSize, distanceSource: "simulated" }, PILOT_PRICING, PILOT_COMPENSATION);
      expect(b.priceCents).toBe(q.price_cents);
      expect(b.courierPayCents).toBe(q.courier_pay_cents);
      expect(Number.isInteger(b.contributionCents)).toBe(true);
    }
    expect(a.pricingVersion).toBe(PILOT_PRICING.version);
  });

  it("monthly figures use stated volume and are omitted without it", () => {
    const five = a.bands.find((b) => b.loadedMiles === 5 && b.batchSize === 1)!;
    expect(a.monthly).toEqual({ deliveries: 132, revenueCents: 132 * five.priceCents, contributionCents: 132 * five.contributionCents });
    const none = assessProspectPricing({ estDailyOrders: null, category: null }, PILOT_PRICING, PILOT_COMPENSATION);
    expect(none.monthly).toBeNull();
    expect(none.caveats.join(" ")).toContain("No volume stated");
  });

  it("batching never makes a band less viable than standalone", () => {
    for (const m of ASSESSMENT_BANDS_MILES) {
      const s = a.bands.find((b) => b.loadedMiles === m && b.batchSize === 1)!, b3 = a.bands.find((b) => b.loadedMiles === m && b.batchSize === 3)!;
      expect(b3.contributionCents).toBeGreaterThanOrEqual(s.contributionCents);
    }
    expect(["discuss_standard_pricing", "discuss_with_batching", "not_viable_at_policy"]).toContain(a.recommendation);
  });
});

describe("B67 follow-up drafts", () => {
  it("carry no personal data, ask the founder to personalise, and are sendable only with consent", () => {
    const d = followupDraft({ businessName: "Synthetic Bakery", consent: false, reason: "interest" });
    expect(d.sendable).toBe(false);
    expect(d.body).toContain("founder to personalise");
    expect(followupDraft({ businessName: "Synthetic Bakery", consent: true, reason: "at_risk" }).subject).toContain("Checking in");
  });
  it("the stage list mirrors the mandated pipeline", () => {
    expect(PIPELINE_STAGES).toEqual(["PROSPECT", "INTEREST_RECEIVED", "QUALIFIED", "INTERVIEWED", "PRICING_REVIEW", "PRICE_ACCEPTED", "PILOT_COMMITTED", "ONBOARDING", "ACTIVE", "AT_RISK", "INACTIVE"]);
  });
});

import { quoteOrder, type Quote } from "../pricing/engine";
import type { CourierCompensationParams, MerchantPricingParams, Policy } from "../pricing/policy";

/** B67 merchant pipeline. Stages are DERIVED in the database from recorded facts; this list mirrors the DB check. */
export const PIPELINE_STAGES = ["PROSPECT", "INTEREST_RECEIVED", "QUALIFIED", "INTERVIEWED", "PRICING_REVIEW", "PRICE_ACCEPTED",
  "PILOT_COMMITTED", "ONBOARDING", "ACTIVE", "AT_RISK", "INACTIVE"] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

/** Planning bands, NOT measurements: no merchant address has been routed when a prospect is assessed. */
export const ASSESSMENT_BANDS_MILES = [2, 5, 8, 12] as const;
export const ASSESSMENT_OPERATING_DAYS = 22;

export interface AssessmentInput { estDailyOrders: number | null; category: string | null }
export interface AssessmentBand {
  loadedMiles: number; batchSize: number; priceCents: number; courierPayCents: number; contributionCents: number;
  minContributionCents: number; viable: boolean; reasons: string[];
}
export interface PricingAssessment {
  kind: "prospect_pricing_assessment"; distanceBasis: "planning_band"; distanceSource: "simulated";
  pricingVersion: string; compensationVersion: string; operatingDaysPerMonth: number;
  estDailyOrders: number | null; volumeStated: boolean;
  bands: AssessmentBand[];
  typicalBandMiles: number;
  monthly: { deliveries: number; revenueCents: number; contributionCents: number } | null;
  viableBands: number[]; nonViableBands: number[];
  recommendation: "discuss_standard_pricing" | "discuss_with_batching" | "not_viable_at_policy";
  caveats: string[];
}

function band(miles: number, batch: number, pricing: Policy<MerchantPricingParams>, comp: Policy<CourierCompensationParams>): AssessmentBand {
  const q: Quote = quoteOrder({ loadedMiles: miles, extraStops: 0, packageCount: 1, serviceLevel: "scheduled", batchSize: batch, distanceSource: "simulated" }, pricing, comp);
  return { loadedMiles: miles, batchSize: batch, priceCents: q.price_cents, courierPayCents: q.courier_pay_cents, contributionCents: q.contribution_cents,
    minContributionCents: q.min_contribution_cents, viable: q.economically_viable, reasons: q.reasons };
}

/**
 * Indicative pricing for a qualified prospect from the ACTIVE pricing and compensation policies.
 * Standalone (batch 1) and a 3-order batch per band. Volume figures use the prospect's STATED volume and are labelled so.
 * It never sets a price: the founder reviews it with the merchant and records PRICE_ACCEPTED with evidence.
 */
export function assessProspectPricing(i: AssessmentInput, pricing: Policy<MerchantPricingParams>, comp: Policy<CourierCompensationParams>): PricingAssessment {
  const bands = ASSESSMENT_BANDS_MILES.flatMap((m) => [band(m, 1, pricing, comp), band(m, 3, pricing, comp)]);
  const standalone = bands.filter((b) => b.batchSize === 1);
  const viableBands = standalone.filter((b) => b.viable).map((b) => b.loadedMiles);
  const nonViableBands = standalone.filter((b) => !b.viable).map((b) => b.loadedMiles);
  const typical = standalone.find((b) => b.loadedMiles === 5)!;
  const daily = i.estDailyOrders ?? null;
  const monthly = daily && daily > 0
    ? { deliveries: daily * ASSESSMENT_OPERATING_DAYS, revenueCents: daily * ASSESSMENT_OPERATING_DAYS * typical.priceCents,
        contributionCents: daily * ASSESSMENT_OPERATING_DAYS * typical.contributionCents }
    : null;
  const batchedViable = bands.some((b) => b.batchSize === 3 && b.viable);
  const recommendation = typical.viable ? "discuss_standard_pricing" : batchedViable ? "discuss_with_batching" : "not_viable_at_policy";
  return {
    kind: "prospect_pricing_assessment", distanceBasis: "planning_band", distanceSource: "simulated",
    pricingVersion: pricing.version, compensationVersion: comp.version, operatingDaysPerMonth: ASSESSMENT_OPERATING_DAYS,
    estDailyOrders: daily, volumeStated: daily !== null, bands, typicalBandMiles: 5, monthly, viableBands, nonViableBands, recommendation,
    caveats: [
      "Distances are planning bands, not routed merchant addresses.",
      daily === null ? "No volume stated; monthly figures omitted." : "Monthly figures use the prospect's stated volume (unverified).",
      "Indicative only: not a quote, not a commitment, and not sent to the merchant.",
    ],
  };
}

/** Deterministic follow-up draft (no inference charge). It is a draft for founder review; nothing sends it. */
/** No personal data in the draft (erasure-safe): the founder adds the greeting when personalising. */
export function followupDraft(p: { businessName: string; consent: boolean; reason: "interest" | "at_risk" }): { subject: string; body: string; sendable: boolean } {
  const hi = "Hi,";
  const subject = p.reason === "interest" ? `Ziplogistics deliveries for ${p.businessName}` : `Checking in on ${p.businessName} deliveries`;
  const body = p.reason === "interest"
    ? `${hi}\n\nThanks for your interest in Ziplogistics. Could we schedule 20 minutes to learn how you deliver today, your typical volumes and delivery windows? I will bring an indicative price for your area.\n\n— (founder to personalise before sending)`
    : `${hi}\n\nWe have not seen deliveries from ${p.businessName} recently. Has something changed in your schedule or needs? I would value 10 minutes to hear what would help.\n\n— (founder to personalise before sending)`;
  return { subject, body, sendable: p.consent };
}

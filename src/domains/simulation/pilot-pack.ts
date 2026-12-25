import { DEFAULT_SCENARIO, DENSITY_POLICY_V1, type ScenarioConfig } from "./sim";
import { founderEconomics, PLANNING_CONSERVATIVE, type OperatingModelCode, type AssumptionSet } from "../economics/founder";

/**
 * San Antonio pilot simulation pack (synthetic operating-day rehearsals). Scenarios A/B/C x normal/adverse days.
 * Day profiles are labelled assumptions about a plausible pilot day, not observed data.
 */
export const DAY_PROFILES: Record<"normal" | "adverse", { label: string; apply: (c: ScenarioConfig) => ScenarioConfig }> = {
  normal: { label: "Normal weekday: 70% scheduled florist/bakery/medical runs, light delays", apply: (c) => c },
  adverse: {
    label: "Adverse day: storm + I-35 congestion (speed effect via +60% repositioning), 25% merchant delays, 4% failures, 60% courier acceptance, 5% cancellations",
    apply: (c) => ({ ...c, repositioningMilesPerRoute: c.repositioningMilesPerRoute * 1.6, merchantDelayProbability: 0.25, merchantDelayMinutes: 12,
      failureRate: 0.04, courierAcceptanceRate: 0.6, cancellationRate: 0.05 }),
  },
};

export const PILOT_SCENARIOS: Record<OperatingModelCode, { label: string; config: ScenarioConfig }> = {
  A: { label: "A · founder-only, 3 anchor merchants, 15/day", config: { ...DEFAULT_SCENARIO, merchants: 3, dailyDeliveries: 15, density: DENSITY_POLICY_V1 } },
  B: { label: "B · mixed, 8 merchants, 45/day", config: { ...DEFAULT_SCENARIO, merchants: 8, dailyDeliveries: 45, density: DENSITY_POLICY_V1 } },
  C: { label: "C · non-driving founder, 12 merchants, 70/day", config: { ...DEFAULT_SCENARIO, merchants: 12, dailyDeliveries: 70, density: DENSITY_POLICY_V1 } },
};

export function runPilotPack(a: AssumptionSet = PLANNING_CONSERVATIVE) {
  return (Object.keys(PILOT_SCENARIOS) as OperatingModelCode[]).flatMap((model) => (["normal", "adverse"] as const).map((day) => {
    const cfg = DAY_PROFILES[day].apply(PILOT_SCENARIOS[model].config);
    const fe = founderEconomics(cfg, a, model);
    const s = fe.sim;
    return {
      scenario: model, day, label: PILOT_SCENARIOS[model].label, dayProfile: DAY_PROFILES[day].label,
      dailyRevenueCents: s.daily.revenueCents, dailyOperatingProfitCents: s.daily.operatingProfitCents,
      monthlyOperatingProfitCents: fe.metrics.operatingProfitCents, founderEconomicIncomeCents: fe.metrics.founderEconomicIncomeCents,
      founderHours: fe.metrics.founderWorkingHours, courierNetHourlyCents: s.courier.netHourlyCents, deliveriesPerHour: s.courier.deliveriesPerHour,
      deadheadRatio: s.courier.deadheadRatio, successRate: s.courier.successRate, unfulfilledShare: s.capacity.unfulfilledShare,
      decisions: s.decisions, minPayOverFloorCents: s.minPayOverFloorCents,
    };
  }));
}

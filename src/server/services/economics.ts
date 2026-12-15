import type { Q } from "../db";
import { loadPolicies } from "./operations";
import type { AssumptionSet, OperatingModelCode } from "@/domains/economics/founder";
import { DEFAULT_SCENARIO, type ScenarioConfig } from "@/domains/simulation/sim";

type SP = Record<string, string | string[] | undefined>;

/** Active + reference assumption sets from the DB registry. No fallback: a missing active set is an error, not demo data. */
export async function loadAssumptions(q: Q): Promise<{ active: AssumptionSet; all: AssumptionSet[] }> {
  const rows = await q<{ version: string; label: string; kind: "planning" | "historical"; status: "active" | "reference" | "retired"; payload: Omit<AssumptionSet, "version" | "label" | "kind" | "status"> }>(
    "select version, label, kind, status, payload from public.financial_assumption_versions where status <> 'retired' order by status, created_at desc");
  const all = rows.map((r) => ({ ...r.payload, version: r.version, label: r.label, kind: r.kind, status: r.status === "active" ? "active" : "reference" }) as AssumptionSet);
  const active = all.find((a) => a.status === "active");
  if (!active) throw new Error("No active financial assumption set. An owner must activate one in the registry.");
  return { active, all };
}

const NUM: (keyof ScenarioConfig)[] = ["dailyDeliveries", "merchants", "operatingDaysPerMonth", "scheduledShare", "scheduledRouteDensity", "founderHoursPerDay",
  "courierAcceptanceRate", "startingCashCents", "receivableDays", "seed"];
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

export async function economicsInputs(q: Q, sp: SP) {
  const [{ active, all }, policies] = await Promise.all([loadAssumptions(q), loadPolicies(q)]);
  const version = typeof sp.assumptions === "string" ? sp.assumptions : active.version;
  const assumptions = all.find((a) => a.version === version) ?? active;
  const base: ScenarioConfig = { ...DEFAULT_SCENARIO, pricing: policies.pricing, compensation: policies.compensation };
  for (const k of NUM) {
    const v = sp[k as string];
    if (typeof v === "string" && v !== "" && Number.isFinite(Number(v))) (base as unknown as Record<string, number>)[k] = Number(v);
  }
  base.dailyDeliveries = clamp(Math.round(base.dailyDeliveries), 1, 300);
  base.merchants = clamp(Math.round(base.merchants), 1, 50);
  base.operatingDaysPerMonth = clamp(Math.round(base.operatingDaysPerMonth), 1, 31);
  base.scheduledShare = clamp(base.scheduledShare, 0, 1);
  base.courierAcceptanceRate = clamp(base.courierAcceptanceRate, 0, 1);
  const model = (["A", "B", "C"].includes(String(sp.model)) ? String(sp.model) : "B") as OperatingModelCode;
  return { base, assumptions, all, active, model };
}

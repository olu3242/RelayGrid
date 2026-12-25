/**
 * B18 network & territory intelligence. Forecasts are statistical estimates from recorded orders only; they are
 * never presented as merchant commitments. Expansion recommendations require every gate to pass.
 */
export interface DemandRow { date: string; zone: string; orders: number }

/** Weekday-seasonal exponential smoothing per zone. */
export function forecastDemand(history: DemandRow[], horizonDays: number, alpha = 0.4) {
  const byZone = new Map<string, DemandRow[]>();
  for (const r of history) byZone.set(r.zone, [...(byZone.get(r.zone) ?? []), r]);
  const zones = [...byZone.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([zone, rows]) => {
    rows.sort((a, b) => a.date.localeCompare(b.date));
    const level: number[] = Array(7).fill(NaN);
    for (const r of rows) {
      const dow = new Date(`${r.date}T12:00:00Z`).getUTCDay();
      level[dow] = Number.isNaN(level[dow]!) ? r.orders : alpha * r.orders + (1 - alpha) * level[dow]!;
    }
    const overall = rows.length ? rows.reduce((s, r) => s + r.orders, 0) / rows.length : 0;
    const last = rows.at(-1)?.date ?? new Date().toISOString().slice(0, 10);
    const forecast = Array.from({ length: horizonDays }, (_, i) => {
      const d = new Date(`${last}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + i + 1);
      const v = level[d.getUTCDay()]!;
      return { date: d.toISOString().slice(0, 10), orders: Math.round((Number.isNaN(v) ? overall : v) * 10) / 10 };
    });
    return { zone, observations: rows.length, forecast };
  });
  const obs = history.length;
  return { zones, confidence: obs >= 56 ? 0.8 : obs >= 14 ? 0.6 : 0.3, kind: "estimate" as const };
}

export interface ZoneStats { zone: string; merchants: number; deliveries: number; contributionCents: number; onTimeRate: number; availableCourierHours: number; demandCourierHours: number }

export function coverageGaps(zones: ZoneStats[]) {
  return zones.map((z) => {
    const ratio = z.demandCourierHours ? z.availableCourierHours / z.demandCourierHours : Infinity;
    return { zone: z.zone, capacityRatio: Number.isFinite(ratio) ? Math.round(ratio * 100) / 100 : null,
      status: ratio < 0.9 ? "shortage" : ratio > 1.6 ? "oversupply" : "balanced" } as const;
  });
}

export interface ExpansionInput { committedRecurringDailyOrders: number; deliveryDensityPerSqMi: number; avgRouteContributionCents: number; qualifiedCourierHours: number; requiredCourierHours: number; onTimeRate: number; workingCapitalCents: number; requiredWorkingCapitalCents: number; opsReadinessPass: boolean }

export function expansionRecommendation(i: ExpansionInput) {
  const gates = [
    { gate: "committed recurring demand >= 20 orders/day", pass: i.committedRecurringDailyOrders >= 20 },
    { gate: "delivery density >= 1.5 orders per sq mi/day", pass: i.deliveryDensityPerSqMi >= 1.5 },
    { gate: "positive average route contribution", pass: i.avgRouteContributionCents > 0 },
    { gate: "qualified courier capacity covers demand", pass: i.qualifiedCourierHours >= i.requiredCourierHours },
    { gate: "on-time reliability >= 95%", pass: i.onTimeRate >= 0.95 },
    { gate: "working capital covers requirement", pass: i.workingCapitalCents >= i.requiredWorkingCapitalCents },
    { gate: "operational readiness register passing", pass: i.opsReadinessPass },
  ];
  return { recommend: gates.every((g) => g.pass), gates, territoryCommercialization: "disabled (D-003)" as const };
}

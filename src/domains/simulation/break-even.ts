/** B126: the two targets a setting has to meet at once. */
export const LATE_TARGET_PCT = 5;
export const meetsBoth = (c: { late_pct: number; after_fixed_per_day_cents: number }) => c.late_pct <= LATE_TARGET_PCT && c.after_fixed_per_day_cents >= 0;

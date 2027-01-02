/** Turns the daily rows of public.insights into what the page shows. Ratios are made from sums, never from averages of days. */
export interface Day { day: string; booked: number; delivered: number; failed: number; timed: number; on_time: number; routes: number; drops: number; minutes: number; revenue: number; pay: number; variable: number; net: number }
/** Whole weeks, so that no point of a chart stands for fewer days than its neighbours. */
export const PERIODS = [[7, "7 days"], [28, "4 weeks"], [91, "13 weeks"], [364, "52 weeks"]] as const;

const KEYS = ["booked", "delivered", "failed", "timed", "on_time", "routes", "drops", "minutes", "revenue", "pay", "variable", "net"] as const;
export function total(days: Day[]): Omit<Day, "day"> {
  const t = Object.fromEntries(KEYS.map((k) => [k, 0])) as Omit<Day, "day">;
  for (const d of days) for (const k of KEYS) t[k] += Number(d[k]);
  return t;
}
const ratio = (a: number, b: number, digits = 1) => (b ? Math.round((a / b) * 10 ** digits) / 10 ** digits : null);
export const onTime = (t: Omit<Day, "day">) => ratio(100 * t.on_time, t.timed);
export const margin = (t: Omit<Day, "day">) => t.revenue - t.pay - t.variable;
export const marginPct = (t: Omit<Day, "day">) => ratio(100 * margin(t), t.revenue);
export const perHour = (t: Omit<Day, "day">) => ratio(60 * t.drops, t.minutes, 2);
export const netPerHour = (t: Omit<Day, "day">) => ratio(60 * t.net, t.minutes, 0);

/** One point for a day up to four weeks, else one for seven days. Groups are counted back from today, so the newest one is always whole. */
export function points(days: Day[]): (Omit<Day, "day"> & { from: string; to: string })[] {
  const size = days.length > 28 ? 7 : 1, out = [];
  for (let end = days.length; end > 0; end -= size) { const part = days.slice(Math.max(0, end - size), end); out.unshift({ ...total(part), from: part[0]!.day, to: part.at(-1)!.day }); }
  return out;
}
/** Round steps for an axis from zero: 1, 2 or 5 times a power of ten, at most `most` of them. */
export function ticks(max: number, most = 4): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / most, p = 10 ** Math.floor(Math.log10(raw)), step = Math.max([1, 2, 5, 10].find((m) => m * p >= raw)! * p, Number.EPSILON);
  return Array.from({ length: Math.ceil(max / step - 1e-9) + 1 }, (_, i) => Math.round(i * step * 1e6) / 1e6);
}

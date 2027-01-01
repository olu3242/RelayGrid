/**
 * B116: may this delivery time be promised? An order with the window [start, end] fits when, for every span of time that
 * contains its window, the orders that must be done inside that span are no more than the couriers on shift can do in it.
 * That is the test for meeting every deadline; checking only the order's own hours would miss a full afternoon behind it.
 * The database applies the same rule when an order is booked (app_private.promise_fits); a test compares the two.
 */
export interface Span { start: Date; end: Date }

export const courierHours = (shifts: Span[], a: Date, b: Date) =>
  shifts.reduce((h, s) => h + Math.max(0, Math.min(s.end.getTime(), b.getTime()) - Math.max(s.start.getTime(), a.getTime())), 0) / 3_600_000;

export function promiseFits(booked: Span[], shifts: Span[], perHour: number, want: Span): boolean {
  const a0 = want.start.getTime(), b0 = want.end.getTime();
  const from = new Set([a0, ...booked.map((x) => x.start.getTime()).filter((t) => t < a0)]);
  const to = [...new Set([b0, ...booked.map((x) => x.end.getTime()).filter((t) => t > b0)])].sort((x, y) => x - y);
  for (const a of from) {
    const ends = booked.filter((x) => x.start.getTime() >= a).map((x) => x.end.getTime()).sort((x, y) => x - y);
    let n = 0;
    for (const b of to) {
      while (n < ends.length && ends[n]! <= b) n++;
      if (n + 1 > perHour * courierHours(shifts, new Date(a), new Date(b))) return false;
    }
  }
  return true;
}

/** The first of the offered times that fits; null = none of them. */
export const nextFree = (booked: Span[], shifts: Span[], perHour: number, slots: Span[]) => slots.find((s) => promiseFits(booked, shifts, perHour, s)) ?? null;

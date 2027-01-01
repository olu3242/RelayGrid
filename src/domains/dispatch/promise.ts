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
  const from = [want.start, ...booked.map((x) => x.start).filter((t) => t < want.start)];
  const to = [want.end, ...booked.map((x) => x.end).filter((t) => t > want.end)];
  return from.every((a) => to.every((b) =>
    booked.filter((x) => x.start >= a && x.end <= b).length + 1 <= perHour * courierHours(shifts, a, b)));
}

/** The first of the offered times that fits; null = none of them. */
export const nextFree = (booked: Span[], shifts: Span[], perHour: number, slots: Span[]) => slots.find((s) => promiseFits(booked, shifts, perHour, s)) ?? null;

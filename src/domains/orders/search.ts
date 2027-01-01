/** B97: filters for the order list, parsed from the address bar. Anything unrecognised is ignored, never passed to SQL. */
export const ORDER_GROUPS = {
  attention: { label: "Needs attention", statuses: ["draft", "quoted", "on_hold", "failed", "return_required", "disputed"] },
  active: { label: "Under way", statuses: ["confirmed", "ready_for_pickup", "planned", "offered", "assigned", "arrived_pickup", "picked_up", "in_transit", "arrived_dropoff"] },
  delivered: { label: "Delivered", statuses: ["delivered", "settlement_pending", "settled", "closed"] },
  ended: { label: "Cancelled or returned", statuses: ["cancelled", "returned"] },
} as const;
export type OrderGroup = keyof typeof ORDER_GROUPS;
export const ORDER_PAGE = 50;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Params = Record<string, string | string[] | undefined>;
export interface OrderFilter { q: string; group: OrderGroup | null; from: string | null; to: string | null; before: string | null }

const one = (v: string | string[] | undefined) => (typeof v === "string" ? v.trim() : "");
const day = (v: string) => (/^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toJSON()?.startsWith(v) ? v : null);

export function parseOrderFilter(sp: Params): OrderFilter {
  const group = one(sp.status), before = one(sp.before);
  return { q: one(sp.q).slice(0, 100), group: Object.hasOwn(ORDER_GROUPS, group) ? (group as OrderGroup) : null,
    from: day(one(sp.from)), to: day(one(sp.to)), before: UUID.test(before) ? before : null };
}
/** A literal "contains" pattern: what the person typed never acts as a wildcard. */
export const likeContains = (q: string) => `%${q.replace(/[\\%_]/g, "\\$&")}%`;

export function orderQuery(f: OrderFilter, before?: string): string {
  const p = new URLSearchParams();
  if (f.q) p.set("q", f.q);
  if (f.group) p.set("status", f.group);
  if (f.from) p.set("from", f.from);
  if (f.to) p.set("to", f.to);
  if (before) p.set("before", before);
  return p.toString();
}

import type { Q } from "./db";
import { myWorkspaces } from "./workspaces";

/**
 * Who is looking at an order, for the order pages (B96/B97). RLS decides which rows exist for a person; this narrows it to orders they
 * sent, booked for their business, or run operations for. A courier's finished routes stay out: RLS keeps those rows readable, but a
 * list of past recipients and addresses is not something a courier needs.
 */
export async function orderScope(q: Q, me: string) {
  const ws = (await myWorkspaces(q)).filter((w) => w.enabled);
  const platform = ws.filter((w) => w.organization_kind === "platform").map((w) => w.role ?? "");
  const shops = ws.filter((w) => w.persona === "merchant");
  const has = (...r: string[]) => platform.some((x) => r.includes(x));
  return { me, staff: has("owner", "admin", "dispatcher", "finance"), operates: has("owner", "admin", "dispatcher"), governs: has("owner", "admin"),
    shops: shops.map((w) => w.organization_id!), photoShops: shops.filter((w) => ["owner", "admin", "dispatcher"].includes(w.role ?? "")).map((w) => w.organization_id!) };
}
export type OrderScope = Awaited<ReturnType<typeof orderScope>>;
/** SQL condition over `o` with parameters $1 = person, $2 = their businesses, $3 = platform staff. */
export const IN_SCOPE = "(o.customer_user_id = $1::uuid or o.organization_id = any($2::uuid[]) or $3::boolean)";
export const scopeParams = (s: OrderScope) => [s.me, s.shops, s.staff];

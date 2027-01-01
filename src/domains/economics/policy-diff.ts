import { quoteOrder } from "../pricing/engine";
import { CourierCompensationParams, MerchantPricingParams, type Policy } from "../pricing/policy";

type Json = string | number | boolean | null | { [k: string]: Json } | Json[];
export interface PolicyChange { key: string; from: string; to: string }

const flat = (o: Json, at = ""): Record<string, string> => o !== null && typeof o === "object" && !Array.isArray(o)
  ? Object.assign({}, ...Object.entries(o).map(([k, v]) => flat(v, at ? `${at}.${k}` : k))) as Record<string, string> : { [at]: JSON.stringify(o) };

/** B100: what activating a policy would change, one line per setting, so the decision is made on the numbers and not the version name. */
export function policyChanges(active: Json, draft: Json): PolicyChange[] {
  const a = flat(active), b = flat(draft);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((k) => a[k] !== b[k]).map((key) => ({ key, from: a[key] ?? "not set", to: b[key] ?? "removed" }));
}

const SAMPLES = [{ miles: 3, batch: 1 }, { miles: 5, batch: 1 }, { miles: 10, batch: 1 }, { miles: 5, batch: 3 }];
export interface PolicySample { miles: number; batch: number; price: number; pay: number; left: number; held: boolean }

/** B100: the quoting engine's own answer for a few ordinary deliveries under a pair of policies. */
export function policySamples(pricing: Policy<unknown>, comp: Policy<unknown>): PolicySample[] {
  const p = { version: pricing.version, params: MerchantPricingParams.parse(pricing.params) }, c = { version: comp.version, params: CourierCompensationParams.parse(comp.params) };
  return SAMPLES.map(({ miles, batch }) => {
    const q = quoteOrder({ loadedMiles: miles, extraStops: 0, packageCount: 1, serviceLevel: "standard", batchSize: batch, distanceSource: "simulated" }, p, c);
    return { miles, batch, price: q.price_cents, pay: q.courier_pay_cents, left: q.contribution_cents, held: !q.economically_viable };
  });
}
/** No single delivery could be sold: new orders would all be held until they can share a route. */
export const holdsEverySingle = (s: PolicySample[]) => s.filter((x) => x.batch === 1).every((x) => x.held);

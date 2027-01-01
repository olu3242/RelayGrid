import { quoteOrder } from "./engine";
import type { CourierCompensationParams, MerchantPricingParams, Policy } from "./policy";

/** B133: what one parcel costs at a few distances, from the prices in force. The same engine prices real orders. */
export function samplePrices(pricing: Policy<MerchantPricingParams>, comp: Policy<CourierCompensationParams>) {
  return [2, 4, 6, 10].map((miles) => ({ miles, cents: quoteOrder({ loadedMiles: miles, extraStops: 0, packageCount: 1, weightGrams: 1000, serviceLevel: "standard", distanceSource: "approximate" }, pricing, comp).price_cents }));
}

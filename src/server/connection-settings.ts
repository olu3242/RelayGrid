import { CHECKR_ENV } from "./adapters/checkr-test";
import { messagingMissing } from "./adapters/messaging";
import { STRIPE_ENV } from "./adapters/stripe-test";
import type { Env } from "./adapters/provider-http";

/** Every switch, in the order people see it, and what this installation still lacks before it can be turned on. Names only, never values. */
export const SWITCHES = {
  customer_updates: { name: "Delivery updates to recipients", says: "Emails or texts a recipient when a delivery is booked, on its way, delivered or failed. Only for orders where the merchant recorded that they agreed." },
  alert_messages: { name: "Alerts outside the app", says: "Sends critical alerts to the on-call contact below, and once more after an hour if nobody reacts." },
  automatic_dispatch: { name: "Automatic dispatch", says: "Plans waiting orders and offers them to free couriers without a click, inside the limits below. Every pay floor and check stays the same." },
  denser_routes: { name: "Fuller routes", says: "“Plan for free couriers” and automatic dispatch let a lone order wait while it can still arrive on time, so it can share a route." },
  card_payments_test: { name: "Card payment of invoices (test)", says: "Merchants see “Pay by card” on invoices. Test cards only: no real money." },
  screening_test: { name: "Courier screening (test)", says: "Couriers go through the provider’s test page. A test result never counts as a background check." },
  payouts_test: { name: "Courier payouts (test)", says: "Approved payouts go to the provider’s test mode. No real money moves." },
  delivery_promise: { name: "Delivery times we can keep", says: "An order is booked only for a time the couriers on shift can meet. A full time is refused with the next free one. Turn this on only when couriers publish their hours." },
  late_control: { name: "Act before an order is late", says: "Warns Operations, the merchant and the recipient, plans again, and lets a promised order go out at its last safe moment with a smaller margin. Never at a loss; courier pay floors stay the same." },
  merchant_api: { name: "Merchants’ own systems", says: "Merchant owners can make a key with which their shop or till sends orders here." },
  merchant_webhooks: { name: "Delivery updates to merchants’ systems", says: "Sends each status change, signed, to the address a merchant gave." },
  weekly_report: { name: "Weekly report by email", says: "Emails the week’s numbers to the on-call contact every Monday. The report page works without this." },
} as const;
export type SwitchKey = keyof typeof SWITCHES;

export type Features = Record<"customer_updates" | "card_payments_test" | "screening_test" | "payouts_test" | "delivery_promise" | "merchant_api" | "merchant_webhooks", boolean>;
export const channelsReady = (env: Env = process.env) => ({ email: messagingMissing(env, "email")?.length === 0, sms: messagingMissing(env, "sms")?.length === 0 });

export function switchMissing(key: SwitchKey, env: Env = process.env): string[] {
  const lacks = (keys: string[]) => keys.filter((k) => !env[k]);
  if (key === "customer_updates" || key === "alert_messages") {
    const [email, sms] = [messagingMissing(env, "email"), messagingMissing(env, "sms")];
    return email === null && sms === null ? ["EMAIL_PROVIDER or SMS_PROVIDER"] : [...new Set([...(email ?? []), ...(sms ?? [])])];
  }
  if (key === "card_payments_test" || key === "payouts_test") return lacks(STRIPE_ENV);
  if (key === "screening_test") return lacks(CHECKR_ENV);
  if (key === "merchant_webhooks") return lacks(["WEBHOOK_SIGNING_KEY"]);
  if (key === "weekly_report") { const m = messagingMissing(env, "email"); return m ?? ["EMAIL_PROVIDER"]; }
  return [];
}

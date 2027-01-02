import { INFERENCE_ENV, modelFromEnv } from "./adapters/inference";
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
  route_additions: { name: "One more order on an accepted route", says: "Before a new route is made, a courier who has not started yet is asked to take a nearby order too, for more pay. The courier may say no; the route and its pay then stay as they were." },
  time_pricing: { name: "Prices by delivery time", says: "A wide time costs less, a tight or nearly full one more. Merchants see it before they book. Needs “Delivery times we can keep”. The percentages are below." },
  live_progress: { name: "Live arrival times", says: "Every scan moves the arrival times after it, and recipients see when and how many stops come first. Couriers can choose to share their location during a route; recipients and merchants never see it." },
  pickup_readiness: { name: "Is the parcel ready?", says: "Merchants can say that a pickup is ready or will be late. The courier, the plan and the arrival times follow." },
  merchant_signup: { name: "Merchant sign-up", says: "Opens the page where a business applies. Nothing happens until you approve it on the merchants page." },
  pickup_photo: { name: "Photo at every pickup", says: "A courier cannot leave the shop with a parcel before taking a photo of it. While this is off, a scan is enough and the photo is optional." },
  tracking_photo: { name: "Drop-off photo on the tracking page", says: "After delivery, anyone with the tracking link sees the photo taken at the door. Pickup photos are never shown there." },
  label_scan: { name: "Scan at pickup and drop-off", says: "An order with printed labels leaves the shop only when every parcel was scanned, and is delivered only when each was scanned again. If a label cannot be read, a photo and a note do. While this is off, scanning is offered but not needed." },
  report_feed: { name: "Reports for Power BI", says: "An owner can make a key with which Power BI reads the figures. Read-only, without any customer name, phone number or address. Turning this off stops every key at once." },
  intake_limits: { name: "Limits that pause new orders", says: "Pauses new orders by itself when a limit below is passed, and opens them again when it is fine. Booked orders go on." },
  ai_model: { name: "AI model", says: "The main switch for everything below that uses AI. Needs a monthly budget, set on the Agents page; when it is used up, AI stops and the rest goes on. What a feature reads is sent to the AI company." },
  ai_assistant: { name: "AI answers in the assistant", says: "Staff ask in their own words. It reads only what that person may see, courier names are replaced before anything is sent, and it can suggest but not act." },
  ai_intake: { name: "Orders from an email, PDF or photo", says: "A merchant pastes or uploads a message and gets filled-in order forms to check. Names, phone numbers and addresses in it go to the AI company; we do not keep the message." },
  ai_drafts: { name: "AI drafts", says: "Writes a first version of support replies, merchant follow-ups and the day’s summary. A person reads, changes and sends every one." },
  ai_photo_check: { name: "AI photo check", says: "Looks at new pickup and drop-off photos and flags the unclear ones for Operations. Never stops a courier. The photos go to the AI company." },
  ai_agents: { name: "AI in the background agents", says: "The eight agents think with the AI model instead of fixed rules when something happens. They still only suggest. Needs the background worker." },
} as const;
export type SwitchKey = keyof typeof SWITCHES;

export type Features = Record<"customer_updates" | "card_payments_test" | "screening_test" | "payouts_test" | "delivery_promise" | "merchant_api" | "merchant_webhooks" | "time_pricing" | "live_progress" | "pickup_readiness" | "pickup_photo" | "label_scan" | "report_feed" | "ai_assistant" | "ai_intake" | "ai_drafts" | "ai_photo_check" | "ai_agents", boolean>;
export const channelsReady = (env: Env = process.env) => ({ email: messagingMissing(env, "email")?.length === 0, sms: messagingMissing(env, "sms")?.length === 0 });

export function switchMissing(key: SwitchKey, env: Env = process.env): string[] {
  const lacks = (keys: string[]) => keys.filter((k) => !env[k]);
  if (key === "customer_updates" || key === "alert_messages") {
    const [email, sms] = [messagingMissing(env, "email"), messagingMissing(env, "sms")];
    return email === null && sms === null ? ["EMAIL_PROVIDER or SMS_PROVIDER"] : [...new Set([...(email ?? []), ...(sms ?? [])])];
  }
  if (key === "card_payments_test" || key === "payouts_test") return lacks(STRIPE_ENV);
  if (key === "screening_test") return lacks(CHECKR_ENV);
  if (key.startsWith("ai_")) return modelFromEnv(env).client ? [] : env.INFERENCE_PROVIDER && env.INFERENCE_PROVIDER !== "anthropic" && env.INFERENCE_PROVIDER !== "none" ? ["INFERENCE_PROVIDER"] : lacks([...INFERENCE_ENV]).concat(env.INFERENCE_PROVIDER === "none" ? ["INFERENCE_PROVIDER"] : []);
  if (key === "merchant_webhooks") return lacks(["WEBHOOK_SIGNING_KEY"]);
  if (key === "weekly_report") { const m = messagingMissing(env, "email"); return m ?? ["EMAIL_PROVIDER"]; }
  return [];
}

import { createHmac, timingSafeEqual } from "node:crypto";
import { basic, callProvider, form, ProviderError, providerUrl, type Env, type FetchLike } from "./provider-http";

export type Channel = "email" | "sms";
export interface Outgoing { id: string; to: string; subject: string; text: string }
export interface Sender { provider: string; send(m: Outgoing): Promise<string | null> }

/** Resend. The message id is the idempotency key, so a repeat after a lost answer is not delivered twice. */
export class ResendEmail implements Sender {
  readonly provider = "resend";
  constructor(private o: { key: string; from: string; url: string; fetcher?: FetchLike }) {}
  async send(m: Outgoing) {
    try {
      const r = await callProvider("the email provider", `${this.o.url}/emails`, { method: "POST",
        headers: { authorization: `Bearer ${this.o.key}`, "content-type": "application/json", "idempotency-key": m.id },
        body: JSON.stringify({ from: this.o.from, to: [m.to], subject: m.subject, text: m.text }) }, this.o.fetcher);
      return typeof r.id === "string" ? r.id : null;
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      if (e.code === "invalid_idempotent_request") return null;                      // accepted earlier, with an older tracking link in it
      throw e.code === "concurrent_idempotent_requests" ? new ProviderError(e.message, true, true, e.code) : e;
    }
  }
}

/** Twilio has no idempotency key: a request that may have arrived is never repeated. */
export class TwilioSms implements Sender {
  readonly provider = "twilio";
  constructor(private o: { account: string; token: string; from: string; url: string; statusUrl?: string; fetcher?: FetchLike }) {}
  async send(m: Outgoing) {
    try {
      const r = await callProvider("the text provider", `${this.o.url}/2010-04-01/Accounts/${encodeURIComponent(this.o.account)}/Messages.json`, { method: "POST",
        headers: { authorization: basic(this.o.account, this.o.token), "content-type": "application/x-www-form-urlencoded" },
        body: form({ To: m.to, Body: m.text, [this.o.from.startsWith("MG") ? "MessagingServiceSid" : "From"]: this.o.from, ...(this.o.statusUrl ? { StatusCallback: this.o.statusUrl } : {}) }) }, this.o.fetcher);
      return typeof r.sid === "string" ? r.sid : null;
    } catch (e) {
      if (e instanceof ProviderError && e.reached) throw new ProviderError(`${e.message}; it may have been sent, so it is not repeated`, false, true, e.code);
      throw e;
    }
  }
}

export const twilioWebhookUrl = (env: Env) => `${(env.AUTH_SITE_URL ?? "").replace(/\/+$/, "")}/api/webhooks/twilio`;
/** B120: Twilio signs the address it was given plus every field, sorted by name, with the account's token. */
export function verifyTwilioSignature(url: string, fields: Record<string, string>, header: string | null, token: string | undefined): boolean {
  if (!token || !header) return false;
  const want = createHmac("sha1", token).update(url + Object.keys(fields).sort().map((k) => k + fields[k]).join("")).digest(), got = Buffer.from(header, "base64");
  return got.length === want.length && timingSafeEqual(got, want);
}

const NEEDS = { resend: ["RESEND_API_KEY", "EMAIL_FROM"], twilio: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "SMS_FROM"] };
/** Names of the settings still missing for a channel. `null` = the channel is off. */
export function messagingMissing(env: Env, channel: Channel): string[] | null {
  const key = channel === "email" ? "EMAIL_PROVIDER" : "SMS_PROVIDER", want = channel === "email" ? "resend" : "twilio", v = env[key] || "off";
  if (v === "off") return null;
  if (v !== want) throw new Error(`${key} must be off or ${want}`);
  return [...NEEDS[want as keyof typeof NEEDS], "AUTH_SITE_URL"].filter((k) => !env[k]);
}
export function messengerFromEnv(env: Env = process.env, fetcher?: FetchLike): Partial<Record<Channel, Sender>> {
  const on = (c: Channel) => {
    const m = messagingMissing(env, c);
    if (m?.length) throw new Error(`${c} is not fully set up: missing ${m.join(", ")}`);
    return m !== null;
  };
  return {
    ...(on("email") ? { email: new ResendEmail({ key: env.RESEND_API_KEY!, from: env.EMAIL_FROM!, url: providerUrl(env, "RESEND_API_URL", "https://api.resend.com"), fetcher }) } : {}),
    ...(on("sms") ? { sms: new TwilioSms({ account: env.TWILIO_ACCOUNT_SID!, token: env.TWILIO_AUTH_TOKEN!, from: env.SMS_FROM!, url: providerUrl(env, "TWILIO_API_URL", "https://api.twilio.com"), statusUrl: twilioWebhookUrl(env).startsWith("https:") ? twilioWebhookUrl(env) : undefined, fetcher }) } : {}),
  };
}

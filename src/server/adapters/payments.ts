import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * B28 provider-neutral payments, payouts and screening. The only provider is SIMULATED: no account, no real funds,
 * no background checks. State machines mirror app_private.payment_transitions / payout_transitions (parity is unit-tested
 * against the migration text) and the DB re-enforces every transition.
 */
export const PAYMENT_STATES = ["PENDING", "AUTHORIZED", "CAPTURED", "FAILED", "REFUNDED", "PARTIALLY_REFUNDED", "DISPUTED", "RECONCILED"] as const;
export type PaymentState = (typeof PAYMENT_STATES)[number];
export const PAYMENT_TRANSITIONS: Record<PaymentState, PaymentState[]> = {
  PENDING: ["AUTHORIZED", "FAILED"], AUTHORIZED: ["CAPTURED", "FAILED"],
  CAPTURED: ["PARTIALLY_REFUNDED", "REFUNDED", "DISPUTED", "RECONCILED"],
  PARTIALLY_REFUNDED: ["PARTIALLY_REFUNDED", "REFUNDED", "DISPUTED", "RECONCILED"],
  DISPUTED: ["CAPTURED", "REFUNDED", "PARTIALLY_REFUNDED"], REFUNDED: ["RECONCILED"], FAILED: [], RECONCILED: [],
};
export const PAYOUT_STATES = ["PENDING", "ELIGIBLE", "HELD", "APPROVED", "SUBMITTED", "PAID", "FAILED", "RECONCILED"] as const;
export type PayoutState = (typeof PAYOUT_STATES)[number];
export const PAYOUT_TRANSITIONS: Record<PayoutState, PayoutState[]> = {
  PENDING: ["ELIGIBLE", "HELD"], ELIGIBLE: ["APPROVED", "HELD"], HELD: ["ELIGIBLE"], APPROVED: ["SUBMITTED", "HELD"],
  SUBMITTED: ["PAID", "FAILED"], FAILED: ["ELIGIBLE"], PAID: ["RECONCILED"], RECONCILED: [],
};
export const canMove = <S extends string>(t: Record<S, S[]>, from: S, to: S) => t[from].includes(to);

/** Webhook signatures: header `t=<unix>,v1=<hex hmac-sha256("t.body")>`; 5-minute tolerance; constant-time compare. */
export function signWebhook(body: string, secret: string, now = Date.now()): string {
  const t = Math.floor(now / 1000);
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}
export type WebhookCheck = { ok: true } | { ok: false; reason: "missing_secret" | "malformed" | "bad_signature" | "stale" };
export function verifyWebhook(body: string, header: string | null, secret: string | undefined, now = Date.now(), toleranceSec = 300): WebhookCheck {
  if (!secret) return { ok: false, reason: "missing_secret" };
  const parts = Object.fromEntries((header ?? "").split(",").map((kv) => kv.split("=", 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !/^[0-9a-f]{64}$/.test(parts.v1 ?? "")) return { ok: false, reason: "malformed" };
  const want = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  const got = Buffer.from(parts.v1!, "hex");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, reason: "bad_signature" };
  if (Math.abs(now / 1000 - t) > toleranceSec) return { ok: false, reason: "stale" };
  return { ok: true };
}

export interface ProviderEvent { id: string; type: string; intentId?: string; payoutId?: string; to: string; amountCents?: number; providerRef: string }

/**
 * Deterministic simulated processor: produces the provider events a real processor would send. Event ids are derived
 * from (intent, operation, sequence) so a replayed call yields the same id and the DB treats it as a duplicate.
 */
export class SimulatedPaymentProvider {
  readonly id = "simulated";
  authorize(intentId: string, amountCents: number, opts: { decline?: boolean } = {}): ProviderEvent {
    return { id: `sim_${intentId}_auth`, type: opts.decline ? "payment.failed" : "payment.authorized", intentId, to: opts.decline ? "FAILED" : "AUTHORIZED", amountCents, providerRef: `sim_pi_${intentId.slice(0, 8)}` };
  }
  capture(intentId: string, amountCents: number): ProviderEvent {
    return { id: `sim_${intentId}_capture`, type: "payment.captured", intentId, to: "CAPTURED", amountCents, providerRef: `sim_pi_${intentId.slice(0, 8)}` };
  }
  refund(intentId: string, amountCents: number, seq: number, full: boolean): ProviderEvent {
    return { id: `sim_${intentId}_refund_${seq}`, type: "payment.refunded", intentId, to: full ? "REFUNDED" : "PARTIALLY_REFUNDED", amountCents, providerRef: `sim_re_${seq}` };
  }
  dispute(intentId: string): ProviderEvent { return { id: `sim_${intentId}_dispute`, type: "payment.disputed", intentId, to: "DISPUTED", providerRef: "sim_dp" }; }
  submitPayout(payoutId: string): ProviderEvent { return { id: `sim_${payoutId}_submit`, type: "payout.submitted", payoutId, to: "SUBMITTED", providerRef: `sim_po_${payoutId.slice(0, 8)}` }; }
  settlePayout(payoutId: string, fail = false): ProviderEvent {
    return { id: `sim_${payoutId}_${fail ? "failed" : "paid"}`, type: fail ? "payout.failed" : "payout.paid", payoutId, to: fail ? "FAILED" : "PAID", providerRef: `sim_po_${payoutId.slice(0, 8)}` };
  }
}

/** Simulated screening: always labelled SIMULATED_*; never presented as a completed background check. */
export class SimulatedScreeningProvider {
  readonly id = "simulated";
  result(checkId: string, opts: { consider?: boolean; validDays?: number; today?: Date } = {}) {
    const exp = new Date(opts.today ?? new Date()); exp.setUTCDate(exp.getUTCDate() + (opts.validDays ?? 365));
    return { checkId, result: opts.consider ? "SIMULATED_CONSIDER" : "SIMULATED_CLEAR", expiresOn: exp.toISOString().slice(0, 10),
      note: "simulated provider — not a real background check" } as const;
  }
}

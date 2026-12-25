/** Integer minor units (cents) only. Deterministic half-up rounding. */
export type Cents = number;

export function assertCents(n: number, label = "amount"): Cents {
  if (!Number.isSafeInteger(n)) throw new Error(`${label} must be an integer number of cents, got ${n}`);
  return n;
}

/** amount * bps / 10000, rounded half-up (half away from zero for negatives). */
export function applyBps(amount: Cents, bps: number): Cents {
  assertCents(amount);
  assertCents(bps, "bps");
  const p = amount * bps;
  return p >= 0 ? Math.floor((p + 5000) / 10000) : -Math.floor((-p + 5000) / 10000);
}

/** Round a fractional cent value half-up to an integer. */
export function roundCents(x: number): Cents {
  return x >= 0 ? Math.floor(x + 0.5) : -Math.floor(-x + 0.5);
}

export function ceilCents(x: number): Cents {
  return Math.ceil(x - 1e-9);
}

export function formatUsd(c: Cents): string {
  const sign = c < 0 ? "-" : "";
  const abs = Math.abs(c);
  return `${sign}$${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
}

/** Split total into n parts; remainder cents go to the first parts (matches ledger allocation in SQL). */
export function splitEvenly(total: Cents, n: number): Cents[] {
  assertCents(total);
  if (n <= 0) throw new Error("n must be positive");
  const base = Math.floor(total / n);
  const rem = total % n;
  return Array.from({ length: n }, (_, i) => base + (i < rem ? 1 : 0));
}

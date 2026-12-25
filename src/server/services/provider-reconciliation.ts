import { assertCapability, assertCurrency, toTransaction, type ProviderEvent, type ProviderTransaction } from "../adapters/payments";
import { withService, type Q } from "../db";
import { log } from "../log";

/**
 * B80 simulated provider ledger: the simulated provider's own record of what it did, kept apart from what we received
 * (provider_event_inbox). `issue` records a transaction the way a processor would before sending its webhook, so a test
 * can issue and then deliver late, twice, with a different amount, or never.
 */
export class SimulatedProviderLedger {
  readonly provider = "simulated";
  constructor(private q: Q) {}
  async issue(ev: ProviderEvent, at = new Date(), currency = "USD"): Promise<ProviderTransaction> {
    const t = toTransaction(ev, at, currency);
    await this.q("select public.sim_provider_record($1)", [JSON.stringify(t)]);
    return t;
  }
  async listTransactions(from: Date, to: Date): Promise<ProviderTransaction[]> {
    assertCapability(this.provider, "list_transactions");
    const rows = (await this.q<{ t: ProviderTransaction[] }>("select public.sim_provider_transactions($1, $2) t", [from, to]))[0]!.t;
    for (const r of rows) assertCurrency(r.currency);
    return rows;
  }
}

/** The pull side of a provider. Only the simulated provider exists; any other id fails explicitly (BLK-003). */
export function providerPull(provider: string, q: Q): { listTransactions(from: Date, to: Date): Promise<ProviderTransaction[]> } {
  assertCapability(provider, "list_transactions");
  return new SimulatedProviderLedger(q);
}

export type ReconResult = { run: string; pulled: number; matched: number; in_flight: number; findings: number };

/** The pull is the server's call to the provider (service credentials), never the signed-in user's. */
export const pullTransactions = (provider: string, from: Date, to: Date) => withService(null, (q) => providerPull(provider, q).listTransactions(from, to));

/**
 * Compare under `as`'s identity: the service (scheduled) or a signed-in finance user (manual), whom the RPC authorizes. The pull
 * finishes before that transaction opens: holding one pooled connection while waiting for another can deadlock a small pool.
 */
export async function reconcileProvider(as: <T>(fn: (q: Q) => Promise<T>) => Promise<T>, provider: string, from: Date, to: Date, source: "manual" | "scheduled", runKey: string | null = null): Promise<ReconResult> {
  const txns = await pullTransactions(provider, from, to);
  return (await as((q) => q<{ r: ReconResult }>("select public.reconcile_provider_transactions($1, $2, $3, $4, $5, $6) r",
    [provider, from, to, JSON.stringify(txns), source, runKey])))[0]!.r;
}

/**
 * Worker timer: once per America/Chicago day (after provider_recon_schedule.local_time) pull the provider's transactions
 * over the lookback window and compare. A failure is recorded and retried with backoff, then dead-lettered into a
 * finance intervention.
 */
export async function runScheduledProviderReconciliation(workerId: string, now = new Date()): Promise<ReconResult | { due: false; reason?: string } | null> {
  type Due = { due: boolean; reason?: string; run_key?: string; provider?: string; from?: string; to?: string };
  const due = await withService(null, (q) => q<{ d: Due }>("select public.provider_recon_due($1) d", [now])).then((x) => x[0]!.d);
  if (!due.due) return { due: false, reason: due.reason };
  try {
    return await reconcileProvider((fn) => withService(null, fn), due.provider!, new Date(due.from!), new Date(due.to!), "scheduled", due.run_key!);
  } catch (e) {
    const status = await withService(null, (q) => q<{ s: string }>("select public.provider_recon_failed($1, $2, $3) s", [due.run_key, (e as Error).message, now]))
      .then((x) => x[0]!.s).catch(() => "unrecorded");
    log.error("provider reconciliation failed", { worker: workerId, run_key: due.run_key, status, error: (e as Error).message });
    return null;
  }
}

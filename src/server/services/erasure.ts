import type { Q } from "@/server/db";
import type { EvidenceStore } from "@/server/adapters/storage";
import type { IdentityAdmin } from "@/server/adapters/identity-admin";
import { stripeTestFromEnv, type StripeTest } from "@/server/adapters/stripe-test";

type Tx = <T>(fn: (q: Q) => Promise<T>) => Promise<T>;
export interface ErasureReport { claimed: number; completed: number; held: number; failed: { id: string; error: string; status: string }[] }

/**
 * B81 (L20) erasure lifecycle worker step. Tasks exist only for approved erasure requests (planned by the database when
 * `decide_erasure` completes). Evidence: the database decides, marks the object purged and returns its path in the same
 * transaction that deletes the bytes, so a failed delete rolls the decision back; a hold found at run time parks the task.
 * Identity: the adapter deletes the provider account, then the task completes. Every failure backs off and, after
 * `erasure_max_attempts`, dead-letters into a `privacy` intervention.
 */
export async function processErasureTasks(tx: Tx, store: EvidenceStore, admin: IdentityAdmin, opts: { now?: Date; limit?: number; payouts?: () => Pick<StripeTest, "deleteAccount"> | null } = {}): Promise<ErasureReport> {
  const now = (opts.now ?? new Date()).toISOString();
  const report: ErasureReport = { claimed: 0, completed: 0, held: 0, failed: [] };
  const tasks = await tx((q) => q<{ id: string; kind: string; target_id: string; user_id: string }>(
    "select id::text, kind, target_id, user_id::text from public.claim_erasure_tasks($1::timestamptz, $2)", [now, opts.limit ?? 20]));
  report.claimed = tasks.length;
  for (const t of tasks) {
    try {
      if (t.kind === "evidence_object") {
        const r = await tx(async (q) => {
          const [{ d }] = (await q<{ d: { action: string; storage_path?: string; backend?: string } }>(
            "select public.erase_evidence_object($1, $2::timestamptz) d", [t.id, now])) as [{ d: { action: string; storage_path?: string; backend?: string } }];
          if (d.action === "delete") {
            if (d.backend !== store.backend) throw new Error(`evidence is on backend ${d.backend}; this worker's store is ${store.backend}`);
            await store.delete(d.storage_path!);
          }
          return d.action;
        });
        if (r === "held") report.held++; else report.completed++;
      } else if (t.kind === "payout_account") {                     // B118: the courier's account at the payment provider
        const stripe = (opts.payouts ?? stripeTestFromEnv)();
        if (!stripe) throw new Error("the payment provider is not connected, so the payout account cannot be deleted there");
        const outcome = await stripe.deleteAccount(t.target_id);
        await tx((q) => q("select public.complete_erasure_task($1, $2)", [t.id, `stripe_test: ${outcome}`]));
        report.completed++;
      } else {
        const outcome = await tx((q) => admin.deleteUser(t.user_id, q));
        await tx((q) => q("select public.complete_erasure_task($1, $2)", [t.id, `${admin.id}: ${outcome}`]));
        report.completed++;
      }
    } catch (e) {
      const error = String((e as Error).message).slice(0, 300);
      const status = await tx((q) => q<{ s: string }>("select public.erasure_task_failed($1, $2, $3::timestamptz) s", [t.id, error, now]))
        .then((x) => x[0]!.s).catch(() => "unrecorded");
      report.failed.push({ id: t.id, error, status });
    }
  }
  return report;
}

"use server";
import { act, str, num } from "@/server/action";
import { asUser } from "@/server/auth";

const P = "/app/finance";

export async function settle(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.settle_order($1)", [str(f, "order")])); return "Order settled to ledger (simulated payments)."; });
}

export async function settleReturn(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.settle_returned_order($1)", [str(f, "order")])); return "Return settled: courier paid for the attempt and return; merchant billing follows the return assessment (D-020)."; });
}

export async function runBatch(f: FormData) {
  return act(P, async () => {
    const id = await asUser(async (q) => (await q<{ id: string }>("select public.run_settlement_batch($1, $2)::text id", [str(f, "start"), str(f, "end")]))[0]!.id);
    return `Settlement batch ${id.slice(0, 8)} created: orders settled; courier payouts are instructions awaiting screening and approval (simulated — no money moves).`;
  });
}

export async function reconcile(f: FormData) {
  return act(P, async () => {
    const r = await asUser(async (q) => (await q<{ r: { ok?: boolean; balanced?: boolean } }>("select public.reconcile_settlement_batch($1) r", [str(f, "batch")]))[0]!.r);
    return `Reconciliation: ${JSON.stringify(r)}`;
  });
}

export async function recordTip(f: FormData) {
  return act(P, async () => {
    const cents = Math.round((num(f, "amount") ?? 0) * 100);
    await asUser((q) => q("select public.record_tip($1, $2, $3)", [str(f, "order"), cents, `tip-ui-${str(f, "order")}-${cents}-${str(f, "nonce")}`]));
    return "Tip recorded to tips payable (never counted toward courier minimums).";
  });
}

export async function saveFixedCost(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.upsert_fixed_cost($1, $2, $3, $4, $5)", [str(f, "id") || null, str(f, "label"), str(f, "category"), Math.round((num(f, "monthly") ?? 0) * 100), str(f, "active") !== "no"]));
    return "Fixed cost saved.";
  });
}

export async function billReturn(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.bill_return_assessment($1)", [str(f, "id")])); return "Merchant return charge posted to receivables (simulated)."; });
}

export async function adjudicateReturn(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.adjudicate_return($1, $2, $3, $4)", [str(f, "id"), str(f, "responsibility"), str(f, "note"), `ui-adj-${str(f, "id")}-${str(f, "nonce")}`]));
    return "Adjudicated: the held assessment was superseded with a new, snapshotted decision.";
  });
}

"use server";
import { act, str, num } from "@/server/action";
import { asUser, requireSession } from "@/server/auth";
import { applyProviderFinding, compareWithTestProvider } from "@/server/services/connections";
import { reconcileProvider } from "@/server/services/provider-reconciliation";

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

/** B58: finance controls that existed in the database (B23/B12/B66) with no surface. Every money state stays simulated. */
export async function payoutControl(f: FormData) {
  return act(P, async () => {
    const op = str(f, "op"), id = str(f, "id");
    if (op === "approve") { await asUser((q) => q("select public.approve_payout($1)", [id])); return "Payout approved by you. The simulated or test provider takes it from here; no real money moves."; }
    if (op === "release") { await asUser((q) => q("select public.release_payout_hold($1)", [id])); return "Hold released; the payout returns to the approval queue."; }
    throw new Error("unknown payout action");
  });
}

export async function resolveDispute(f: FormData) {
  return act(P, async () => {
    const outcome = str(f, "outcome"), note = str(f, "note");
    if (note.length < 10) throw new Error("Write a rationale (at least 10 characters).");
    const amount = outcome === "refund" ? Math.round((num(f, "amount") ?? 0) * 100) : 0;
    await asUser((q) => q("select public.resolve_dispute($1, $2, $3, $4)", [str(f, "order"), outcome, amount, note]));
    return outcome === "refund" ? `Dispute closed with a $${(amount / 100).toFixed(2)} refund (simulated).` : "Dispute closed; the charge stands.";
  });
}

export async function resolveProviderEvent(f: FormData) {
  return act(P, async () => {
    const note = str(f, "note");
    if (note.length < 10) throw new Error("Write what was checked (at least 10 characters).");
    await asUser((q) => q("select public.resolve_provider_event($1::bigint, $2)", [str(f, "id"), note]));
    return "Provider event marked resolved with your note.";
  });
}

/** B72: balanced two-line adjustment and full reversal (immutable ledger). Finance actor checks run in the database. */
export async function adjustment(f: FormData) {
  return act(P, async () => {
    const debit = str(f, "debit"), credit = str(f, "credit");
    if (debit === credit) throw new Error("Debit and credit accounts must differ.");
    const cents = Math.round(Number(str(f, "amount")) * 100);
    if (!Number.isInteger(cents) || cents <= 0) throw new Error("Enter a positive amount.");
    await asUser((q) => q("select public.post_adjustment($1, $2, $3::jsonb)", [`adjustment:${str(f, "key")}`, str(f, "memo"),
      JSON.stringify([{ account: debit, amount_cents: cents }, { account: credit, amount_cents: -cents }])]));
    return "Adjustment posted.";
  });
}

export async function reverseEntry(f: FormData) {
  return act(P, async () => {
    await asUser((q) => q("select public.reverse_entry($1, $2)", [str(f, "id"), str(f, "reason")]));
    return "Entry reversed.";
  });
}

/** B80: merchant invoice for a period (idempotent per merchant and period; issued invoices are immutable). */
export async function issueInvoice(f: FormData) {
  return act(P, async () => {
    const r = await asUser(async (q) => {
      const id = (await q<{ id: string }>("select public.issue_merchant_invoice($1, $2::date, $3::date, $4)::text id", [str(f, "org"), str(f, "from"), str(f, "to"), num(f, "terms") ?? 15]))[0]!.id;
      return (await q<{ n: string; t: string }>("select invoice_number n, total_cents::text t from public.merchant_invoices where id = $1", [id]))[0]!;
    });
    return "Invoice " + r.n + " issued for $" + (Number(r.t) / 100).toFixed(2) + " (simulated payments; nothing is charged).";
  });
}

export async function voidInvoice(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.void_merchant_invoice($1, $2)", [str(f, "id"), str(f, "reason")])); return "Invoice voided. Correct the ledger with an adjustment; it appears on the next invoice."; });
}

/** B80: pull the provider's transaction list for the last N hours and compare it with what we received. */
export async function reconcileProviderNow(f: FormData) {
  return act(P, async () => {
    const hours = Math.min(168, Math.max(1, num(f, "hours") ?? 48));
    const to = new Date(), from = new Date(to.getTime() - hours * 3_600_000);
    await requireSession();                                                  // nothing is pulled for a signed-out caller; the RPC checks the role
    const r = str(f, "provider") === "stripe_test" ? await compareWithTestProvider(asUser, from, to, "manual") : await reconcileProvider((fn) => asUser((q) => fn(q)), "simulated", from, to, "manual");
    return "Provider reconciliation: " + r.pulled + " pulled, " + r.matched + " matched, " + r.in_flight + " in flight, " + r.findings + " finding(s).";
  });
}

/** B119: the provider has it and we do not: record it the way its own event would have. */
export async function recordFinding(f: FormData) {
  return act(P, async () => applyProviderFinding(str(f, "id")));
}

export async function resolveProviderFinding(f: FormData) {
  return act(P, async () => { await asUser((q) => q("select public.resolve_provider_finding($1, $2)", [str(f, "id"), str(f, "note")])); return "Finding resolved with your note."; });
}

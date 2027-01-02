import { randomUUID } from "node:crypto";
import { stripeTestFromEnv } from "@/server/adapters/stripe-test";
import { asUser } from "@/server/auth";
import { Badge, Button, Card, Flash, PageHeader, StatusBadge, Table, usd, short, when } from "../../_ui/ui";
import { adjudicateReturn, adjustment, billReturn, issueInvoice, payoutControl, reconcileProviderNow, recordFinding, resolveProviderFinding, voidInvoice, reverseEntry, reconcile, recordTip, resolveDispute, resolveProviderEvent, runBatch, saveFixedCost, settle, settleReturn } from "./actions";

const orderLink = (o: { id: string; merchant_reference: string | null }) => <a key="order" className="text-accent underline-offset-4 hover:underline" href={`/app/orders/${o.id}`}>{o.merchant_reference ?? short(o.id)}</a>;

export default async function Finance({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => ({
    tb: await q<{ account_code: string; account_name: string; balance_cents: string }>("select * from public.trial_balance()"),
    delivered: await q<{ id: string; merchant_reference: string | null; quoted_price_cents: number; updated_at: Date }>(
      "select id::text, merchant_reference, quoted_price_cents, updated_at from public.delivery_orders where status = 'delivered' order by updated_at limit 30"),
    returned: await q<{ id: string; merchant_reference: string | null; updated_at: Date }>(
      "select id::text, merchant_reference, updated_at from public.delivery_orders where status = 'returned' order by updated_at limit 30"),
    batches: await q<{ id: string; period_start: string; period_end: string; status: string; totals: Record<string, number> }>(
      "select id::text, period_start::text, period_end::text, status, totals from public.settlement_batches order by created_at desc limit 10"),
    entries: await q<{ id: string; kind: string; memo: string | null; posted_at: Date; simulated: boolean; reversed: boolean; total: string }>(
      "select e.id::text, e.kind, e.memo, e.posted_at, e.simulated, exists (select 1 from public.journal_entries r where r.reverses_entry_id = e.id) reversed, (select sum(amount_cents) filter (where amount_cents > 0) from public.journal_lines l where l.entry_id = e.id)::bigint total from public.journal_entries e order by posted_at desc limit 15"),
    assessments: await q<{ id: string; ref: string; charge_kind: string; scenario: string; decision: string; amount_cents: number; basis: string; source: string | null; created_at: Date }>(
      `select a.id::text, coalesce(o.merchant_reference, left(o.id::text, 8)) ref, a.charge_kind, a.scenario, a.decision, a.amount_cents, a.basis,
              a.pricing_snapshot->>'source' source, a.created_at
         from public.return_assessments a join public.delivery_orders o on o.id = a.order_id where a.status = 'open' order by a.created_at limit 30`),
    payouts: await q<{ id: string; courier: string; amount_cents: number; status: string; hold_reason: string | null; created_at: Date }>(
      "select id::text, courier_name courier, amount_cents, status, hold_reason, created_at from public.finance_payout_queue() limit 30"),
    disputed: await q<{ id: string; ref: string; quoted_price_cents: number; updated_at: Date }>(
      "select id::text, coalesce(merchant_reference, left(id::text, 8)) ref, quoted_price_cents, updated_at from public.delivery_orders where status = 'disputed' order by updated_at limit 30"),
    inbox: await q<{ id: string; provider: string; event_type: string; target_kind: string; status: string; reason: string | null; received_at: Date }>(
      "select id::text, provider, event_type, target_kind, status, reason, received_at from public.provider_event_inbox where status in ('parked','mismatch','rejected') and resolved_at is null order by received_at limit 30"),
    accounts: await q<{ code: string; name: string }>("select code, name from public.ledger_accounts order by code"),
    costs: await q<{ id: string; label: string; category: string; monthly_cents: number; active: boolean }>("select id::text, label, category, monthly_cents, active from public.fixed_costs order by created_at"),
    merchants: await q<{ id: string; name: string }>("select id::text, name from public.finance_merchant_directory()"),
    invoices: await q<{ invoice_id: string; invoice_number: string; org: string; period_start: string; period_end: string; total_cents: string; collected_cents: string;
      outstanding_cents: string; due_on: string; status: string; aging_bucket: string; days_past_due: number; simulated: boolean }>(
      `select r.invoice_id::text, r.invoice_number, o.name org, r.period_start::text, r.period_end::text, r.total_cents::text, r.collected_cents::text,
              r.outstanding_cents::text, r.due_on::text, r.status, r.aging_bucket, r.days_past_due, r.simulated
         from public.merchant_receivables r join public.finance_merchant_directory() o on o.id = r.organization_id order by r.period_end desc, r.invoice_number limit 30`),
    reconRuns: await q<{ id: string; source: string; window_from: Date; window_to: Date; pulled: number; matched: number; in_flight: number; findings: number; started_at: Date }>(
      "select id::text, source, window_from, window_to, pulled, matched, in_flight, findings, started_at from public.provider_reconciliation_runs order by started_at desc limit 5"),
    findings: await q<{ id: string; kind: string; provider_txn_id: string; target_kind: string | null; expected: unknown; actual: unknown; created_at: Date; recordable: boolean }>(
      "select f.id::text, f.kind, f.provider_txn_id, f.target_kind, f.expected, f.actual, f.created_at, r.provider = 'stripe_test' and f.kind = 'missing' and f.target_id is not null recordable from public.provider_reconciliation_findings f join public.provider_reconciliation_runs r on r.id = f.run_id where f.status = 'open' order by f.created_at, f.id limit 30"),
  }));
  const net = d.tb.reduce((s, r) => s + Number(r.balance_cents), 0);
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = `${today.slice(0, 7)}-01`;
  const aging = ["current", "1-30", "31-60", "60+"].map((b) => [b, d.invoices.filter((i) => i.aging_bucket === b).reduce((a, i) => a + Number(i.outstanding_cents), 0)] as const);
  const hidden = (n: string, v: string) => <input type="hidden" name={n} value={v} />;
  return (
    <>
      <PageHeader title="Finance" subtitle="Immutable double-entry ledger. Payments and payouts are simulated until a processor is certified — nothing here moves real money." />
      <Flash sp={sp} />
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Trial balance" fold={net === 0} note={net === 0 ? "balanced" : `off by ${usd(net)}`} label="recorded">
          <Table head={["Account", "Name", "Balance"]} empty="No postings yet." rows={d.tb.map((r) => [r.account_code, r.account_name, <span key="b" className="tabular-nums">{usd(r.balance_cents)}</span>])} />
          <p className="mt-2 text-xs text-quiet">Debits positive, credits negative.</p>
          <a className="mt-2 inline-block text-sm font-semibold text-accent underline-offset-4 hover:underline" href="/app/finance/export">Export this month&apos;s journal (CSV)</a>
        </Card>
        <Card title="Delivered, awaiting settlement" className="xl:col-span-2" label="recorded">
          <Table head={["Order", "Price", "Delivered", "", "Tip"]} empty="Nothing to settle." rows={d.delivered.map((o) => [
            orderLink(o), usd(o.quoted_price_cents), when(o.updated_at),
            <form key="s" action={settle}>{hidden("order", o.id)}<Button>Settle</Button></form>,
            <form key="t" action={recordTip} className="flex gap-1">{hidden("order", o.id)}{hidden("nonce", randomUUID().slice(0, 8))}<input name="amount" type="number" min="0.01" step="0.01" placeholder="$" className="w-20!" required /><Button variant="ghost">Add</Button></form>,
          ])} />
        </Card>
        {d.returned.length > 0 && <Card title="Returned to merchant" className="xl:col-span-3" label="recorded">
          <Table head={["Order", "Returned", ""]} rows={d.returned.map((o) => [orderLink(o), when(o.updated_at),
            <form key="r" action={settleReturn}>{hidden("order", o.id)}<Button>Settle return</Button></form>])} />
          <p className="mt-2 text-xs text-quiet">Courier route pay accrues for the attempt and return. Merchant billing is decided separately by responsibility (D-020) and never changes courier pay.</p>
        </Card>}
        {d.assessments.length > 0 && <Card title="Return & redelivery billing (D-020)" className="xl:col-span-3" label="recorded">
          <Table head={["Order", "Kind", "Scenario", "Decision", "Amount", "Basis", "Price source", ""]} rows={d.assessments.map((a) => [a.ref, a.charge_kind, a.scenario,
            <StatusBadge key="d" s={a.decision} />, a.amount_cents ? usd(a.amount_cents) : "—", <span key="b" className="text-soft">{a.basis}</span>, a.source ?? "—",
            a.decision === "charge_merchant" ? <form key="x" action={billReturn}>{hidden("id", a.id)}<Button>Bill merchant</Button></form>
              : <form key="x" action={adjudicateReturn} className="grid min-w-64 gap-1">{hidden("id", a.id)}{hidden("nonce", randomUUID().slice(0, 8))}
                  <select name="responsibility" aria-label="Adjudicated responsibility" defaultValue="unclear">
                    <option value="merchant_wrong_address">A · merchant wrong address</option><option value="merchant_requested">B · merchant requested</option>
                    <option value="recipient_unavailable">C · recipient unavailable</option><option value="courier_error">D · courier error</option>
                    <option value="platform_failure">E · Ziplogistics failure</option><option value="unclear">F · still unclear</option>
                  </select>
                  <input name="note" placeholder="written rationale" minLength={10} required aria-label="Rationale" /><Button variant="ghost">Adjudicate</Button></form>,
          ])} />
        </Card>}
        <Card title="Settlement batches" className="xl:col-span-2" label="simulated">
          <form action={runBatch} className="mb-4 flex flex-wrap items-end gap-2">
            <label>Period start<input type="date" name="start" defaultValue={today} required /></label>
            <label>Period end<input type="date" name="end" defaultValue={today} required /></label>
            <Button>Run batch</Button>
          </form>
          <Table head={["Batch", "Period", "Status", "Totals", ""]} empty="No batches yet." rows={d.batches.map((b) => [
            short(b.id), `${b.period_start} → ${b.period_end}`, <StatusBadge key="s" s={b.status} />, <code key="t" className="text-xs text-quiet">{JSON.stringify(b.totals)}</code>,
            b.status === "posted" ? <form key="r" action={reconcile}>{hidden("batch", b.id)}<Button variant="ghost">Reconcile</Button></form> : null,
          ])} />
        </Card>
        <Card title="Merchant invoices" className="xl:col-span-3" label="simulated">
          <form action={issueInvoice} className="mb-4 flex flex-wrap items-end gap-2">
            <label>Merchant<select name="org" required>{d.merchants.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
            <label>Period start<input type="date" name="from" defaultValue={monthStart} required /></label>
            <label>Period end<input type="date" name="to" defaultValue={today} required /></label>
            <label>Terms (days)<input type="number" name="terms" min="0" max="90" defaultValue="15" className="w-20!" required /></label>
            <Button>Issue invoice</Button>
          </form>
          <div className="mb-3 flex flex-wrap gap-2">{aging.map(([b, v]) => <Badge key={b} tone={b === "current" ? "info" : v > 0 ? "warn" : "muted"}>{b}: {usd(v)}</Badge>)}</div>
          <Table label="Receivables aging" head={["Invoice", "Merchant", "Period", "Total", "Collected", "Outstanding", "Due", "Aging", ""]} empty="No invoices issued yet." rows={d.invoices.map((i) => [
            <a key="n" className="font-semibold text-accent underline-offset-4 hover:underline" href={`/app/invoices/${i.invoice_id}`}>{i.invoice_number}</a>, i.org, `${i.period_start} → ${i.period_end}`,
            usd(i.total_cents), usd(i.collected_cents), usd(i.outstanding_cents), i.due_on, <StatusBadge key="a" s={i.aging_bucket} />,
            i.status === "issued" ? <form key="v" action={voidInvoice} className="flex gap-1">{hidden("id", i.invoice_id)}<input name="reason" required minLength={5} placeholder="void reason" aria-label={`Void reason for ${i.invoice_number}`} className="w-28" /><Button variant="ghost">Void</Button></form> : null])} />
          <p className="mt-2 text-xs text-quiet">Invoices are built from receivable journal lines (each entry is invoiced once), numbered and immutable. A merchant can pay by card only while the test switch in Settings is on; no real money moves (BLK-003).</p>
        </Card>
        <Card title="Provider reconciliation" fold className="xl:col-span-3" label="simulated">
          <form action={reconcileProviderNow} className="mb-4 flex flex-wrap items-end gap-2">
            <label>Look back (hours)<input type="number" name="hours" min="1" max="168" defaultValue="48" className="w-24!" required /></label>
            {stripeTestFromEnv() && <label>Provider<select name="provider" defaultValue="stripe_test"><option value="stripe_test">Payment provider (test)</option><option value="simulated">Simulated</option></select></label>}
            <Button>Reconcile with provider</Button>
          </form>
          <Table label="Provider reconciliation runs" head={["Run", "Source", "Window", "Pulled", "Matched", "In flight", "Findings"]} empty="No reconciliation has run yet. The worker runs one daily at 06:00 America/Chicago." rows={d.reconRuns.map((r) => [
            short(r.id), r.source, `${when(r.window_from)} → ${when(r.window_to)}`, r.pulled, r.matched, r.in_flight, r.findings > 0 ? <Badge key="f" tone="bad">{r.findings}</Badge> : 0])} />
          <Table label="Open provider findings" head={["Kind", "Provider transaction", "Target", "Expected", "Actual", ""]} empty="No open findings." rows={d.findings.map((f) => [
            <StatusBadge key="k" s={f.kind} />, <code key="t" className="text-xs">{f.provider_txn_id}</code>, f.target_kind ?? "—",
            <code key="e" className="text-xs text-quiet">{JSON.stringify(f.expected)}</code>, <code key="a" className="text-xs text-quiet">{JSON.stringify(f.actual)}</code>,
            <form key="r" action={resolveProviderFinding} className="flex gap-1">{hidden("id", f.id)}<input name="note" required minLength={5} placeholder="what was checked" aria-label={`Resolution for ${f.provider_txn_id}`} /><Button variant="ghost">Resolve</Button>{f.recordable && <Button formAction={recordFinding} formNoValidate>Record it</Button>}</form>])} />
          <p className="mt-2 text-xs text-quiet">Compares the provider&apos;s own transaction list with the events we received: missing, duplicate, delayed and mismatched transactions become findings and a finance intervention. Nothing changes payment state automatically.</p>
        </Card>
        <Card title="Courier & fleet payouts" fold={!d.payouts.length} note={`${d.payouts.length} waiting`} className="xl:col-span-3" label="simulated">
          <Table head={["Payout", "Courier", "Amount", "Status", "Hold", "Created", ""]} empty="No payouts awaiting action. Settlement batches create them." rows={d.payouts.map((p) => [
            short(p.id), p.courier, usd(p.amount_cents), <StatusBadge key="s" s={p.status.toLowerCase()} />, <span key="h" className="text-xs text-amber-200/70">{p.hold_reason ?? ""}</span>, when(p.created_at),
            p.status === "ELIGIBLE" ? <form key="a" action={payoutControl}>{hidden("id", p.id)}{hidden("op", "approve")}<Button>Approve</Button></form>
              : p.status === "HELD" ? <form key="a" action={payoutControl}>{hidden("id", p.id)}{hidden("op", "release")}<Button variant="ghost">Release hold</Button></form>
              : <span key="a" className="text-xs text-quiet">{p.status === "PENDING" ? "awaiting screening check" : p.status === "FAILED" ? "provider failed — see reconciliation" : "with the provider (no real money)"}</span>,
          ])} />
          <p className="mt-2 text-xs text-quiet">Fleet drivers&apos; route pay is owed to their fleet partner and paid to the fleet (held until the fleet is verified). A human finance approver signs off each payout; agents cannot. Payouts go to a simulated provider, or to the payment provider in test mode when that switch is on (BLK-003). No real money moves.</p>
        </Card>
        {d.disputed.length > 0 && <Card title="Disputes" className="xl:col-span-3" label="recorded">
          <Table head={["Order", "Price", "Since", "Resolution"]} rows={d.disputed.map((o) => [o.ref, usd(o.quoted_price_cents), when(o.updated_at),
            <form key="r" action={resolveDispute} className="flex min-w-96 flex-wrap gap-1">{hidden("order", o.id)}
              <select name="outcome" aria-label="Outcome" defaultValue="release"><option value="release">Release (charge stands)</option><option value="refund">Refund</option></select>
              <input name="amount" type="number" step="0.01" min="0.01" max={(o.quoted_price_cents / 100).toFixed(2)} placeholder="refund $" aria-label="Refund amount" className="w-24!" />
              <input name="note" placeholder="rationale" minLength={10} required aria-label="Dispute rationale" /><Button variant="ghost">Resolve</Button></form>])} />
        </Card>}
        {d.inbox.length > 0 && <Card title="Provider events needing review" className="xl:col-span-3" label="simulated">
          <Table head={["Event", "Provider", "Type", "Target", "Status", "Reason", "Received", ""]} rows={d.inbox.map((e) => [e.id, e.provider, e.event_type, e.target_kind, <StatusBadge key="s" s={e.status} />,
            <span key="r" className="text-xs text-soft">{e.reason ?? ""}</span>, when(e.received_at),
            <form key="f" action={resolveProviderEvent} className="flex gap-1">{hidden("id", e.id)}<input name="note" placeholder="what was checked" minLength={10} required aria-label="Resolution note" /><Button variant="ghost">Resolve</Button></form>])} />
        </Card>}
        <Card title="Fixed costs (founder economics)" fold>
          <Table head={["Cost", "Monthly", ""]} empty="None recorded." rows={d.costs.map((c) => [c.label, usd(c.monthly_cents), c.active ? <Badge key="a" tone="good">active</Badge> : <Badge key="a">inactive</Badge>])} />
          <form action={saveFixedCost} className="mt-3 grid grid-cols-2 gap-2">
            <label className="col-span-2">Label<input name="label" required minLength={2} /></label>
            <label>Category<select name="category">{["software", "insurance", "vehicle", "phone", "accounting", "legal", "marketing", "other"].map((c) => <option key={c}>{c}</option>)}</select></label>
            <label>Monthly ($)<input name="monthly" type="number" step="0.01" min="0" required /></label>
            <Button className="col-span-2">Add cost</Button>
          </form>
        </Card>
        <Card title="Recent journal entries" fold className="xl:col-span-3" label="recorded">
          <Table head={["Entry", "Kind", "Memo", "Posted", "Amount", "", ""]} rows={d.entries.map((e) => [short(e.id), e.kind, e.memo ?? "", when(e.posted_at), usd(e.total),
            e.simulated ? <Badge key="s" tone="warn">simulated</Badge> : null,
            e.reversed ? <Badge key="r">reversed</Badge> : e.kind !== "reversal" ? <form key="r" action={reverseEntry} className="flex gap-1">{hidden("id", e.id)}
              <input name="reason" required minLength={5} placeholder="reason" aria-label={`Reversal reason for ${short(e.id)}`} className="w-28" /><Button variant="ghost">Reverse</Button></form> : null])} />
        </Card>
        <Card title="Manual adjustment" fold className="xl:col-span-3" label="recorded">
          <form action={adjustment} className="grid gap-2 md:grid-cols-5">
            {hidden("key", randomUUID())}
            <label>Debit<select name="debit" required>{d.accounts.map((a) => <option key={a.code} value={a.code}>{a.code} {a.name}</option>)}</select></label>
            <label>Credit<select name="credit" required>{d.accounts.map((a) => <option key={a.code} value={a.code}>{a.code} {a.name}</option>)}</select></label>
            <label>Amount ($)<input name="amount" type="number" step="0.01" min="0.01" required /></label>
            <label>Memo<input name="memo" required minLength={5} /></label>
            <div className="flex items-end"><Button>Post adjustment</Button></div>
          </form>
          <p className="mt-2 text-xs text-quiet">Entries are immutable: a mistake is corrected by reversal or a new adjustment, never by editing. Every posting is audited and balanced.</p>
        </Card>
      </div>
    </>
  );
}

import { MARK } from "@/lib/brand";

/** B80 merchant invoice document: a pure renderer (unit-tested), every value escaped, integer cents formatted exactly. */
export interface InvoiceDoc {
  invoice: {
    invoice_number: string; period_start: string; period_end: string; issued_at: Date | string; due_on: string; status: string; void_reason: string | null;
    simulated: boolean; charges_cents: string; credits_cents: string; total_cents: string; currency: string; policy_snapshot: Record<string, unknown>;
    merchant: string; collected_cents: string; outstanding_cents: string; aging_bucket: string;
  };
  lines: { line_no: number; kind: string; description: string; amount_cents: string; pricing_version: string | null }[];
}

export const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Exact formatting of integer minor units (no floating point): -1234 -> "-$12.34". */
export function money(cents: string | number | bigint): string {
  const n = BigInt(cents), neg = n < 0n, a = neg ? -n : n;
  const whole = (a / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}$${whole}.${(a % 100n).toString().padStart(2, "0")}`;
}

export function renderInvoiceHtml({ invoice: i, lines }: InvoiceDoc): string {
  const issued = new Date(i.issued_at).toISOString().slice(0, 10);
  const rows = lines.map((l) => `<tr><td>${l.line_no}</td><td>${esc(l.description)}</td><td>${esc(l.kind.replaceAll("_", " "))}</td><td>${esc(l.pricing_version ?? "—")}</td><td class="n">${money(l.amount_cents)}</td></tr>`).join("");
  const banner = [
    i.status === "void" ? `<p class="flag bad">VOID — ${esc(i.void_reason)}</p>` : "",
    i.simulated ? `<p class="flag">SIMULATED — payments are simulated until a processor is certified (BLK-003). This document requests no real payment.</p>` : "",
  ].join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(i.invoice_number)}</title>
<style>
body{font-family:Inter,system-ui,sans-serif;background:#F5F5F0;color:#101010;margin:0;padding:40px}
main{max-width:820px;margin:auto;background:#fff;border-radius:16px;padding:40px;box-shadow:0 1px 3px #0001}
h1{font-family:"Space Grotesk",Inter,sans-serif;margin:0;font-size:28px}.brand{display:flex;justify-content:space-between;align-items:center;border-bottom:4px solid #B8F53C;padding-bottom:16px}
.mark{font-family:"Space Grotesk",sans-serif;font-weight:600;font-size:20px;letter-spacing:-.035em;display:inline-flex;align-items:center;gap:9px}
dl{display:grid;grid-template-columns:repeat(4,1fr);gap:8px 16px;margin:24px 0}dt{font-size:11px;text-transform:uppercase;color:#666}dd{margin:0;font-weight:600}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:8px;border-bottom:1px solid #eee}th{font-size:11px;text-transform:uppercase;color:#666}.n{text-align:right;font-variant-numeric:tabular-nums}
tfoot td{font-weight:700;border:0}.flag{background:#fff6d6;border:1px solid #e8d27a;padding:8px 12px;border-radius:8px;font-size:13px}.bad{background:#ffe1e1;border-color:#e88}
footer{margin-top:24px;font-size:12px;color:#666}@media print{body{background:#fff;padding:0}main{box-shadow:none}}
</style></head><body><main>
<div class="brand"><h1>Invoice ${esc(i.invoice_number)}</h1><span class="mark"><svg viewBox="0 0 40 40" width="30" height="30" aria-hidden="true">${MARK}</svg>Ziplogistics</span></div>
${banner}
<dl><dt>Bill to</dt><dt>Period</dt><dt>Issued</dt><dt>Due</dt>
<dd>${esc(i.merchant)}</dd><dd>${esc(i.period_start)} – ${esc(i.period_end)}</dd><dd>${issued}</dd><dd>${esc(i.due_on)}</dd></dl>
<table><thead><tr><th>#</th><th>Description</th><th>Kind</th><th>Pricing</th><th class="n">Amount</th></tr></thead><tbody>${rows}</tbody>
<tfoot><tr><td colspan="4" class="n">Charges</td><td class="n">${money(i.charges_cents)}</td></tr>
<tr><td colspan="4" class="n">Credits</td><td class="n">${money(-BigInt(i.credits_cents))}</td></tr>
<tr><td colspan="4" class="n">Total (${esc(i.currency)})</td><td class="n">${money(i.total_cents)}</td></tr>
<tr><td colspan="4" class="n">Collected</td><td class="n">${money(i.collected_cents)}</td></tr>
<tr><td colspan="4" class="n">Outstanding · ${esc(i.aging_bucket)}</td><td class="n">${money(i.outstanding_cents)}</td></tr></tfoot></table>
<footer>Return and redelivery charges follow responsibility-based rules (D-020/D-023); courier pay is never reduced by merchant billing. Policy snapshot: ${esc(JSON.stringify(i.policy_snapshot))}</footer>
</main></body></html>`;
}

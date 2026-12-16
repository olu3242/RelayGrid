# Finance operations (B80)

All money in RelayGrid is **simulated** until a processor is selected and certified (BLK-003; `payments_mode = "simulation"`). Nothing here charges a merchant or pays a person. Amounts are integer cents (USD only). Journals are immutable and balanced, and every posting is idempotent on its key.

## Capability matrix

| Requirement | Status | Implementation | Evidence |
|---|---|---|---|
| Merchant invoices + downloadable documents | IMPLEMENTED (simulated) | `issue_merchant_invoice(org, from, to, terms)` builds a numbered invoice `INV-YYYYMM-<org6>-NNNN` from receivable (1100) journal lines. It skips collections, invoices each entry once, is idempotent per merchant and period, and snapshots the policy. Invoices are immutable: the only change allowed is issued → void, with a reason. Lines are append-only. Document: `GET /app/invoices/<id>` (HTML, prints to PDF), access through `merchant_invoice_document` | `99_b80_finance.sql`, `wave-h-finance.test.ts`, E2E `workspace-controls` B80 |
| Merchant receivables + aging | IMPLEMENTED | View `merchant_receivables`: collected (payment credits on the invoice's orders), outstanding, days past due, and bucket (current / 1-30 / 31-60 / 60+ / paid / void). Shown on the finance page and the merchant Statement card | same |
| Courier payable statements | IMPLEMENTED | `my_courier_statement(from, to)` (own data only): route pay, tips, amounts paid, amounts paid to your fleet, amount owed, payouts. Shown on `/app/courier` | `99_b80_finance.sql` |
| Fleet payable accounts | IMPLEMENTED | At each settlement batch `app_private.fleet_reclass` moves a fleet driver's unpaid courier payable (2000) to fleet partner payable (2100, organization = fleet) in one balanced entry per batch and driver (`fleet-reclass:<batch>:<driver>`). Tips (2300) stay with the driver | `99_b80_finance.sql`, WF17 in `wave-f-workflows.test.ts` |
| Fleet statements | IMPLEMENTED | `fleet_statement(org, from, to)` (fleet owner/admin, platform finance): opening, earned per driver, paid, closing, payouts. Shown on `/app/fleet` | same |
| Fleet payout lifecycle | IMPLEMENTED (simulated provider) | `payout_instructions.payee_organization_id` (exactly one payee; fleet ⇔ account 2100). HELD until the fleet organization is verified and active; then `release_payout_hold` → `approve_payout` (a person) → provider events → PAID debits 2100 → batch reconciliation also proves no fleet partner was overpaid. WF05 records it on the fleet's workflow | same |
| Cancellation compensation | IMPLEMENTED (B74) | `courier_cancellation_compensation` | B74 tests |
| Return billing | IMPLEMENTED (B29/B69, D-020/D-023) | responsibility-based return assessments; courier pay never reduced by merchant billing | existing |
| Refunds, reversals, partial captures | IMPLEMENTED (B66) | capture ≤ authorized; refunds ≤ captured; refund reversal; journal reversal | `wave-g-provider-callbacks.test.ts` |
| Disputes, settlement holds | IMPLEMENTED (B66) | dispute hold/release; screening and fleet-verification payout holds | existing |
| Accounting export | IMPLEMENTED (B21) | `/app/finance/export` journal CSV | existing |
| Provider transaction retrieval | IMPLEMENTED (simulated provider) | `providerPull(provider)` → `listTransactions(from, to)`. The simulated provider keeps its own ledger (`app_private.simulated_provider_ledger`, written by `SimulatedProviderLedger.issue`, separate from what we received). The pull runs with service credentials | `wave-h-finance.test.ts` |
| Scheduled comparison | IMPLEMENTED | Worker tick → `provider_recon_due` (daily after 06:00 America/Chicago, 48 h lookback) → pull → `reconcile_provider_transactions`. Recorded in `scheduled_job_runs`; failures retry with backoff, then dead-letter into a finance intervention | same, `99_b80_finance.sql` |
| Missing / duplicate / delayed / mismatched detection | IMPLEMENTED | **missing**: provider has it, we never received it (past the 60-minute delivery allowance; newer ones count as *in flight*). **duplicate**: the provider reports the same capture or payout twice under different ids. **delayed**: received more than 60 minutes after the provider sent it. **mismatched**: different amount or state, or our inbox recorded it as mismatch/rejected. Findings never change payment state; each is a finance intervention until resolved with a note | same |
| Unsupported currencies and capabilities | IMPLEMENTED (explicit failure) | `assertCurrency` (USD only, no conversion) and `assertCapability(provider, cap)`. Unknown providers fail with "not integrated (BLK-003)". The DB refuses non-USD provider records (0A000) | `finance-b80.test.ts`, `99_b80_finance.sql` |

## Not covered

- **No vendor sandbox.** Retrieval and comparison run against the simulated provider only (BLK-003). A real processor needs an adapter that implements `listTransactions` and has its own credentials.
- **Unrecorded at provider** (we hold an event the provider's list lacks) is not flagged. Simulated events are delivered straight to the webhook in many tests, so the check would be noise. It needs a real provider list.
- **Invoices are not delivered**: no email or portal notification (no external communications). Merchants download them from the Statement card.
- **No dunning, credit limits or late fees.** Aging is visible only.
- **USD only**, deliberately.

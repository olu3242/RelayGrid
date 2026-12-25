# Financial reconciliation and payout controls (B66)

## Defect found by WF17 verification
Before B66, `run_settlement_batch` **posted courier pay and tips straight to cash**. Every payout bypassed courier screening, the HELD state, finance approval and the provider lifecycle (`payout_instructions`). Payouts could also never reach `RECONCILED`. This was a financial-safeguard gap. It is fixed, not hidden (D-044).

## Lifecycle now
1. `run_settlement_batch(day)` settles orders (revenue, receivable, payables 2000 courier pay and 2300 tips). It then creates one **payout instruction per courier per payable account**:
   - idempotency key `batch:<batch>:<courier>:<account>`;
   - the amount is what is owed on that account, less open instructions;
   - re-running the batch creates nothing new.
2. A new instruction is `PENDING` → `ELIGIBLE` if `courier_screening_ok`, else `HELD`.
3. A HELD instruction **cannot be approved**. Screening must clear, then finance calls `release_payout_hold`, then `approve_payout`. Finance requires aal2.
4. The provider callback (simulated) is HMAC-signed `POST /api/webhooks/payments`. It moves the instruction SUBMITTED → PAID. On PAID it posts payable → cash on the instruction's `payable_account`, tagged with the batch. Duplicate callbacks are no-ops.
5. `reconcile_settlement_batch(batch)`:
   - checks the ledger invariants;
   - when reconciled, moves the batch's PAID instructions to `RECONCILED`;
   - when not, emits `finance.reconciliation_difference` → FINN.

Payable balances stay outstanding until approval. The test asserts −1300¢ courier pay and −300¢ tips unpaid after the batch, and 0 after approval, payment and reconciliation.

**Environment:** local disposable DB with a simulated payment provider. **No money moves**; no provider account exists (BLOCKED_EXTERNAL for live).

Tests:
- `tests/db/50_b07_b12_operations.sql` (B12 section, stricter lifecycle replacing the old direct-payout assertion);
- `tests/integration/wave-f-workflows.test.ts` (WF17, WF18).

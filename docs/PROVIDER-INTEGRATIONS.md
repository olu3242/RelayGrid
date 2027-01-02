# Provider integrations

Every adapter fails closed. Incomplete configuration stops the app or the adapter; it never falls back silently to a fake success. No live payment, payout, screening, SMS or email is enabled anywhere (NO-GO). `.env.example` lists configuration names only, never values.

## Seams

| Seam | Adapter | Modes | Configuration (env names only) | Hosted state |
|---|---|---|---|---|
| Authentication | `src/server/adapters/supabase-auth.ts` | `AUTH_MODE=local` (local/ci only, D-022) · `AUTH_MODE=supabase` | `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `AUTH_SITE_URL`, `SUPABASE_JWT_SECRET` or `SUPABASE_JWKS`, optional `SUPABASE_EXPECTED_REF` | BLOCKED (BLK-001) |
| Routing | `src/server/adapters/routing.ts` | approximate (haversine × detour) · OSRM (`ROAD_NETWORK_LOCAL`) | `OSRM_URL`, `OSRM_TIMEOUT_MS`, `OSRM_MAX_SNAP_METERS` | not deployed |
| Evidence storage | `src/server/adapters/storage.ts` | `LocalFsStore` · `SupabaseStorageStore` (private bucket, signed links) | `EVIDENCE_BACKEND`, `EVIDENCE_DIR`, `EVIDENCE_BUCKET` | BLOCKED (BLK-001) |
| Payments / payouts | `src/server/adapters/payments.ts` + `receive_provider_event` | simulated provider with signed webhooks; sandbox seam | `PAYMENTS_WEBHOOK_SECRET` (secret store) | SIMULATED (BLK-003) |
| Screening | `screening_checks` + `SimulatedScreeningProvider` | simulated (never shown as completed) | none | BLOCKED (BLK-004) |
| Notifications | `src/server/services/notifications.ts` | capture only (`notifications_mode='capture'`) | none | NO-GO external comms |
| Inference | `src/server/adapters/inference.ts` | deterministic fallback · model within budget | `INFERENCE_PROVIDER`, `INFERENCE_MODEL`, `INFERENCE_MAX_TOKENS`, `INFERENCE_TIMEOUT_MS`, `INFERENCE_INPUT_USD_PER_MTOK`, `INFERENCE_OUTPUT_USD_PER_MTOK`, provider key (secret store) | NOT_TESTED (no approved spend) |

## B106–B115: real providers, test mode

All are off until their settings exist **and** an owner turns on the switch in Settings. Each adapter refuses an address override outside local tests, keeps only the provider's short error code, and never holds a database connection while it waits.

| Use | Adapter | Events come to | Switch | What keeps it a test |
|---|---|---|---|---|
| Recipient updates, alerts (email) | `messaging.ts` · Resend | none | Delivery updates; Alerts outside the app | sends real email once connected: use your own address first |
| Recipient updates, alerts (text) | `messaging.ts` · Twilio | `/api/webhooks/twilio` (STOP, START, failed texts) | same | sends real texts once connected; 08:00–21:00 only for recipients |
| Invoice by card | `stripe-test.ts` · Stripe Checkout | `/api/webhooks/stripe` | Card payment of invoices (test) | live keys, live answers and live events refused; ledger entries are marked simulated |
| Courier payouts | `stripe-test.ts` · Stripe Connect | `/api/webhooks/stripe` | Courier payouts (test) | same |
| Screening | `checkr-test.ts` · Checkr | `/api/webhooks/checkr` | Courier screening (test) | fixed to the test address; a made-up applicant is sent; results are `TEST_*` and never count for eligibility |
| Updates to a merchant's system | `merchant-webhooks.ts` | none | Delivery updates to merchants' systems | goes only to public HTTPS addresses a merchant owner typed; holds status and reference, no money or personal data; signed with `WEBHOOK_SIGNING_KEY` |

Stripe events to enable: `checkout.session.completed`, `checkout.session.expired`, `charge.refunded`, `charge.dispute.created`, `transfer.created`, `transfer.reversed`, and `account.updated` for connected accounts. Checkr: `report.completed`. An answer of 409 asks the provider to send the event again.

## B66 readiness matrix

Status columns:
- **Local contract** means the adapter's behaviour is verified against a local implementation or simulator, with evidence.
- **Sandbox** means a vendor's own test environment.
- **Hosted** means running in the deployed environment.

No vendor sandbox has been used: none is authorized at no cost, and no account exists.

Operating-expense figures are planning estimates for the pilot scale of about 600–1,500 orders a month. They are not quotes, and no vendor has been contacted.

| Capability | Adapter | Configuration | Local contract | Sandbox | Hosted | Est. operating expense | Failure behaviour | Recovery | Outstanding dependency |
|---|---|---|---|---|---|---|---|---|---|
| Payment authorization | `SimulatedPaymentProvider.authorize` → webhook → `receive_provider_event` | `PAYMENTS_WEBHOOK_SECRET` | VERIFIED_LOCAL (G36, wave-g callbacks) | NOT_STARTED | NOT_DEPLOYED | processor % + fixed fee per charge (vendor-dependent) | decline → FAILED, no ledger effect; unknown state → `rejected` + queue | reconciliation queue; finance resolves with a note | processor selection + account (BLK-003) |
| Payment capture | same | same | VERIFIED_LOCAL: posts 1200 Dr / 1100 Cr | NOT_STARTED | NOT_DEPLOYED | included above | early capture parked until authorization; contradiction → `mismatch` | parked events replay automatically; mismatches go to queue | BLK-003 |
| Merchant invoicing | `merchant_statement` (ledger 1100) | none | VERIFIED_LOCAL (statement shows simulated receipts) | n/a | NOT_DEPLOYED | none | statement only, no invoice document | n/a | invoice documents (L24 / WF16) |
| Refunds | webhook refund events | same | VERIFIED_LOCAL: partial, full, over-refund refused, reversal | NOT_STARTED | NOT_DEPLOYED | processor refund fee (vendor-dependent) | over-refund → `rejected`, no effect | queue; re-issue | BLK-003 |
| Disputes | `DISPUTED` state + `resolve_dispute` | same | VERIFIED_LOCAL: held (no posting), queued, won → CAPTURED | NOT_STARTED | NOT_DEPLOYED | chargeback fee (vendor-dependent) | queued as `open_dispute` | evidence pack (B26) + finance | BLK-003; dispute evidence SOP |
| Courier payouts | `create_payout_instruction` → approve → webhook | same | VERIFIED_LOCAL: hold, approve, submit, paid/failed | NOT_STARTED | NOT_DEPLOYED | per-transfer fee (vendor-dependent) | FAILED keeps pay owed (2000/2300 unchanged); >24 h SUBMITTED queued | re-instruct after reconciliation | payout provider + KYC; BLK-003 |
| Fleet payouts | none (payout instructions are per courier) | same | NOT_IMPLEMENTED: ledger account 2100 exists, but no fleet payout path or fleet statement | NOT_STARTED | NOT_DEPLOYED | as courier payouts | as courier payouts | as courier payouts | fleet registry and statements (L24 / WF05) |
| Background screening | `SimulatedScreeningProvider` | none | VERIFIED_LOCAL (simulated; never shown as completed) | NOT_STARTED | NOT_DEPLOYED | per-check fee (vendor-dependent) | missing result keeps the payout HELD | re-request with consent | screening vendor + FCRA process (BLK-004) |
| Routing | `OsrmRouting` | `OSRM_URL`, `OSRM_MAX_SNAP_METERS` | VERIFIED_LOCAL on a synthetic grid (B60) | n/a (self-hosted) | NOT_DEPLOYED | small VM | outage or far snap → APPROXIMATE with a reason | automatic fallback | Texas extract (L28) |
| Evidence storage | `SupabaseStorageStore` / `LocalFsStore` | `EVIDENCE_*` | VERIFIED_LOCAL (LocalFs) | NOT_STARTED | BLOCKED | storage + egress (small) | upload refused, custody step blocked | retry upload | BLK-001 |
| Email | capture-only notifications | none | VERIFIED_LOCAL (capture) | NOT_STARTED | NO-GO | per-message (small) | captured, never sent | n/a | provider + approval for external comms |
| SMS | capture-only notifications | none | VERIFIED_LOCAL (capture) | NOT_STARTED | NO-GO | per-segment + number rental | captured, never sent | n/a | provider, 10DLC registration, approval |
| AI inference | `inference.ts` | `INFERENCE_*` | VERIFIED_LOCAL (fixed rules, budget guard, and the whole path against the local stand-in `tests/fake-model.mjs`) | NOT_TESTED | NOT_DEPLOYED | token-metered within budget | over budget or timeout → deterministic fallback | automatic | approved spend |
| Accounting exports | `export_journal` | none | VERIFIED_LOCAL (rows carry `simulated`) | n/a | NOT_DEPLOYED | none | finance-only | n/a | accounting system mapping (founder) |

## Callback handling (B66)

Every provider event enters through `POST /api/webhooks/payments`:
1. The signature is verified, and stale signatures are refused unrecorded; the provider re-signs on retry.
2. `public.receive_provider_event` records the event exactly once in `provider_event_inbox`, unique per provider and event id.

| Situation | Response | Effect |
|---|---|---|
| New legal event | 200 `applied` | state change + ledger posting, idempotent per event |
| Same event again | 200 `duplicate` (current state) | none |
| Arrives before its predecessor (reachable later) | 202 `parked` | none until the predecessor applies, then replayed in order |
| Contradicts the current state (not reachable) | 202 `mismatch` | none; `provider.event_unresolved` emitted; queued |
| Unknown state, unknown target, amount rule broken | 202 `rejected` | none; queued |

**Ledger:**
- Capture posts processor receivable (1200), not cash.
- Only a reconciliation that matches the provider's own figures (`reconcile_payment_intent`, finance or service) moves 1200 → 1000. Provider acceptance is therefore never final settlement.
- A mismatch is recorded, evented and audited, and the state is not forced.

**Queue:** `payment_reconciliation_queue` (finance) lists:
- unresolved inbox events;
- PENDING/AUTHORIZED intents older than 24 h;
- open disputes;
- payouts SUBMITTED for more than 24 h.

`resolve_provider_event(id, note)` closes an inbox item, with an audit record.

**Invariants verified by `tests/integration/wave-g-provider-callbacks.test.ts`** (evidence `docs/execution/evidence/provider-callbacks.json`):
- every entry balances;
- posted lines are immutable;
- the trial balance is zero;
- duplicates have one effect;
- unresolved states are queued;
- earned courier pay stays owed after a failed payout;
- a duplicate settlement batch returns the same batch.

## Rules
- No secret is committed: `.env.example` lists names only.
- Webhooks are verified before any state is parsed.
- B37 replay protection is preserved: lock first, then a per-intent provider-event gate.
- Simulated data is labelled (`simulated = true` on every journal entry; `any_simulated` on statements).

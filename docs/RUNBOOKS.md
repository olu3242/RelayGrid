# Runbooks and SOPs

**Status: drafts.**
- Only the backup/restore drill (§6.9) and the synthetic operating day (G49) have run, and only on local and CI disposable databases.
- Nothing here counts as R07, R10, R11 or R12 evidence: those need hosted, staffed or rehearsed evidence.
- Hosted steps cannot run until BLK-001 clears and need explicit founder approval.

## 1. Deployment (future, hosted)
1. **Preconditions:** BLK-001 cleared; R06/R25/R27 resolved; founder approval recorded.
2. **Reconcile the hosted schema.** Dump the hosted schema, diff it against `supabase/migrations`, and resolve the drift on a Supabase branch. Never resolve drift directly on production.
3. **Apply migrations** to a staging branch in timestamp order, then run `scripts/db-test.sh`-equivalent checks plus G01–G20 against staging (R09).
   - Staging uses the manual GitHub workflow **staging-database** (`scripts/hosted/migrate.ts`): *rehearse* always rolls back; *apply* rehearses, then commits every pending migration in one transaction.
   - It needs, on the GitHub environment `staging`, the secret `STAGING_DATABASE_URL` (Supabase: Connect → Session pooler, with the password filled in and URL-encoded) and the variable `STAGING_DATABASE_CA` (the project's CA certificate text).
   - The repository is public, so its logs are too. The script prints counts and migration names only.
   - The December 12 pilot (branch `staging/relay-flow`) used the same table names. Its tables, with their rows, are moved to the locked schema `legacy_pilot`; nothing is deleted.
4. **Configure the app runtime** (Vercel or Railway, free/low tier):
   - set the `.env.example` variables, with secrets held in the platform secret store;
   - `AUTH_MODE` must be the hosted adapter, never `local`;
   - `APP_ENV=staging|production`.
   - `EVIDENCE_BACKEND=supabase` with a **private** bucket named in `EVIDENCE_BUCKET`; the app refuses local disk outside local/CI.
   - Database connections (the app refuses a remote database without verified TLS):

     | Process | Supabase endpoint | `DATABASE_POOL_MAX` |
     |---|---|---|
     | Web app on Vercel | transaction pooler, port 6543 | 2 to 3 |
     | Worker | session pooler, port 5432 | 2 to 3 |

     Set `DATABASE_CA_CERT` to the text of the project's CA certificate (Supabase: Database settings → SSL) and keep `sslmode` out of the URL.
5. **Deploy the outbox worker** from `Dockerfile.worker` as one long-running instance, with dead-letter alerting (R11):
   - It uses the same variables as the web app, except `TRUSTED_PROXY=none`. On Railway, set `RAILWAY_DOCKERFILE_PATH=Dockerfile.worker`.
   - It exits with an error when its configuration is wrong. A database it cannot reach is logged and retried.
   - On SIGTERM it finishes the event in hand, for up to 25 s. Give the platform at least 30 s before it kills the process.
6. **Bootstrap a new database, once.** Migrations create no HQ organization, owner or territory.
   1. The owner signs up in the app and verifies their email.
   2. Rehearse with `scripts/hosted/bootstrap-platform.ts` (usage in the file). Without `--apply` it rolls back.
   3. With founder approval, repeat with `--apply`. It is audited and refuses to run twice.
   4. The owner enrols in MFA, which every privileged action still requires.
   5. Supabase Auth settings: *Confirm email* on, and the confirmation and recovery email links pointing to `/auth/confirm?token_hash={{ .TokenHash }}&type=signup` (or `type=recovery`). Opening such a link changes nothing; its button spends the one-time code, so a mail scanner cannot use it up.
   6. Onboard from *Command center* → *Onboarding* (`/app/onboard`) (rehearsed by `npm run test:launch`):
      - Merchant: *Add merchant*, then send the owner the one-time link and record your check.
      - Courier: *Add courier*, then send the link. After the courier saves a vehicle profile, record the review and press *Activate*.
      - Dispatchers, finance, administrators, fleet partners and the staff of a partner are added the same way. A lost, expired or misaddressed link gets *New link*; the earlier one stops working. Until then the owner can use Operations and Finance.
   7. Choose `GEOCODER`. While it is off, merchants and couriers must type coordinates.
   8. Optional: `DIRECTIONS=google` or `apple` gives couriers a Directions button, which opens that company's app with the stop's address.
   9. RelayGrid sends no email or SMS itself (D-017/D-018). Invitation and tracking links have *Copy*, *Email it* and *Text it* buttons that use the sender's own apps.
   10. Customers' own requests appear under *Customer requests* in Operations. Agree the price, then *Confirm* and *Mark ready*.
7. **Rollback:**
   - Redeploy the previous build.
   - Migrations are forward-only, so write a compensating migration rather than editing an applied file.
   - Keep the money/dispatch flags in simulation until certification.

## 2. Backup and recovery (future, hosted)
- Enable PITR on the Supabase plan, and record the retention window.
- **Monthly restore drill:**
  1. Restore to a new branch or project.
  2. Run the trial balance; it must sum to 0.
  3. Count orders and events against production.
  4. Record the result in readiness R07.
- **Evidence files:** the object storage bucket needs versioning, and each object's SHA-256 must match `custody_events.evidence_sha256`.

## 3. Incident response
| Severity | Example | First action | Owner |
|---|---|---|---|
| SEV1 | Data exposure across tenants; money posted incorrectly | Kill switches: `set_agent_enabled(false)` for affected agents; keep `payments_mode`/`dispatch_mode` at simulation; revoke tracking links (`revoke_tracking_links`) | Founder |
| SEV2 | Courier stranded / order failed at scale | Ops workspace → exceptions; reassign (`reassign_route`); contact couriers directly | Founder/ops |
| SEV3 | Worker backlog, late detections | Ops → "Process event queue"; check dead-letter rows | Ops |

After every incident:
- Write the root cause and resolution on the exception record.
- Add a regression test.
- Update this file.

## 4. SOPs

### Merchant onboarding
1. Interest arrives through the landing page (consented), or the founder creates the prospect manually in CRM.
2. The founder has a personal conversation. **No automated outreach.**
3. Advance the prospect through the stages.
4. Invite the owner (`create_invitation`) and verify the organization (HQ, privileged).
5. The merchant creates a test order with synthetic data and reviews the quote.

### Courier onboarding
1. Invite the courier to the platform org, or the fleet partner invites them.
2. The courier completes their profile and vehicle details.
3. HQ records verification (documents and insurance) with a real source. **Never `synthetic` on hosted.**
4. The courier sets availability, sees disclosure-first offers, and can decline without penalty.

### Dispatcher (daily)
1. Ops → "Generate today's recurring".
2. Plan routes per territory, then review the plan explanations and the economics.
3. Offer routes. RELAY ranks couriers; the DB enforces floors.
4. Watch exceptions against their SLA and log recovery attempts.
5. Handle failed deliveries: start a return or re-plan.
6. End of day: detect late deliveries, process the event queue, expire stale offers.

### Settlement (daily)
1. Finance → settle delivered orders, and settle returns.
2. Record tips (all of each tip goes to the courier).
3. Run the settlement batch for the period, then reconcile it.
4. The trial balance must read "balanced". Any difference is a SEV1.

### Founder daily
1. **Morning:** HQ "Needs you now" covers open exceptions, unassigned routes and readiness gaps.
2. **Midday:** drive routes if needed (G05: set availability in the courier workspace).
3. **Evening:** review month-to-date against targets, the pipeline, and agent runs awaiting review.

## 5. UAT scripts (local, synthetic)
Start the stack:
```bash
scripts/with-db.sh npx next start -p 3000
```
Then follow `tests/e2e/pilot.spec.ts` step by step as a human. Each step names the persona email to sign in with from `/signin`. Record pass/fail per step and attach screenshots.

## 6. Operational runbooks (B33)

**Shared first steps for every runbook:**
1. Open `/app/health` (owner/admin/dispatcher/finance).
2. Note the correlation id from the failing response (`x-correlation-id`) and search the JSON logs for it.
3. Acknowledge the alert with a note. Acknowledgement is audited.

Readiness evidence boundaries:
- R07 requires hosted recovery evidence.
- R10 requires actual staffing.
- R11 requires a deployed worker with alerting.
- R12 requires a documented operating-day rehearsal.

Local simulations never satisfy these on their own.

### 6.1 Application unavailable
- **Detect.** `/api/health` is not 200, or the uptime check fails (R26, not configured).
- **Act:**
  1. Check the platform status.
  2. Redeploy the last good build (§1 rollback).
  3. Confirm `/api/ready` returns 200.
  4. Tell couriers to keep working offline: steps queue on the device for up to 72 h (B25).
- **Verify.** Health and ready are both 200, and the courier queues drain (SYNCED).

### 6.2 Database unavailable
- **Detect.** `/api/ready` reports `database` as failing (503).
- **Act:**
  1. Check the Supabase status and connection limits.
  2. Do not switch to demonstration data (no production fallback).
  3. Pause new bookings through the merchant notice; offline couriers keep queueing.
- **Verify.** Readiness is green and `ops_health` loads. Reconcile the trial balance to 0.

### 6.3 Routing provider unavailable
- **Detect.** The `routing_unavailable` alert, or route quality `UNAVAILABLE` / fallback reasons.
- **Act.** Planning continues on APPROXIMATE with conservative pay (D-024). Check `OSRM_URL` health, and restart the OSRM container if it is self-hosted.
- **Verify.** New routes record ROAD_NETWORK_LOCAL again. No courier pay was lowered.

### 6.4 Payment provider unavailable
- **Detect.** The `payment_failures` alert, or webhook signature/delivery errors.
- **Act:**
  1. Settlement keeps posting receivables. Do not mark payments received manually.
  2. Retry webhooks from the provider dashboard. Duplicates are idempotent (G36).
- **Verify.** Payment intents reach their final state, and the ledger is balanced.

### 6.5 Courier offline
- **Detect.** A route is stuck in progress, the courier shows SYNC_PENDING, or the exceptions SLA is breaching.
- **Act:**
  1. Phone the courier. Ask them to reconnect and press "Sync now".
  2. If they are unreachable beyond the SLA, reassign the route (`reassign_route`). The former courier's queued steps then return `conflict:reassigned` and are never applied.
- **Verify.** One custody chain per order, and no duplicate custody events (receipts).

### 6.6 Evidence upload unavailable
- **Detect.** The `evidence_missing` alert, or upload errors.
- **Act:**
  1. Couriers keep photos on the device. Resumable uploads continue later (G29).
  2. Do not complete deliveries without evidence: the evidence gate is in the database.
  3. Check bucket access and signed-link secret rotation.
- **Verify.** `reconcile_missing` entries are resolved, and every checksum matches.

### 6.7 Settlement inconsistency
- **Detect.** The trial balance is not 0, FINN raises a reconciliation difference, or a batch reconciliation fails.
- **Act (SEV1):**
  1. Freeze settlement batches.
  2. Export the journal (`/app/finance/export`) for the period.
  3. Find the entry and correct it only by reversal (`reverse_entry`). Never edit an entry.
- **Verify.** The trial balance is 0, the batch reconciles, and the root cause is written on the exception.

### 6.8 Delivery incident (damage, loss, safety)
- **Act:**
  1. Courier safety comes first: call emergency services if needed.
  2. Open an exception with the evidence.
  3. Hold the order.
  4. Assess return billing by responsibility (D-023): a platform or courier fault never charges the merchant.
  5. Apply a legal hold on the evidence (`set_evidence_legal_hold`).
- **Verify.** The exception is resolved with a root cause, and the hold is recorded.

### 6.9 Data recovery
- **Rehearse:** `scripts/backup-drill.sh`, which dumps the seeded database and restores it into a fresh cluster. It then validates:
  - table and row counts;
  - the ledger balance;
  - the schema fingerprint (functions, policies, relations, triggers);
  - evidence references.

  Latest local evidence: `docs/execution/evidence/backup-drill-latest.json`.
- **Hosted:**
  1. Restore with PITR to a new branch or project.
  2. Run the same validation script against it.
  3. Record the result in R07, which needs staging evidence.

### 6.10 Deployment rollback
- **Act:**
  1. Redeploy the previous build.
  2. Migrations are forward-only. Write a compensating migration and never edit an applied one; `scripts/upgrade-test.sh` proves the upgrade path from the B04–B20 baseline.
- **Verify.** `/api/ready` reports the schema sentinels present and the worker heartbeat fresh.

### 6.11 Founder unavailable
- **Act:**
  1. Agents stay in proposal mode; nothing financial executes without a human.
  2. Pause new merchant onboarding and new territories.
  3. The named backup operator (R10, not yet staffed) handles exceptions and dispatch only, and cannot change pricing, payouts or readiness decisions.
- **Gap.** No backup operator exists. This is why R10 is NOT_TESTED and the controlled-pilot gate stays NO-GO.
- **B68.** Overdue interventions escalate automatically. With no backup recorded, the escalation says so. The recruitment and drill procedure is in BUSINESS-CONTINUITY.md §3.

### 6.12 Intervention queue (B68)
The founder works `/app/hq` → Interventions, ordered by severity, then deadline. Each item names its recovery action. RPC actions run with the listed roles; `manual:` actions map to the sections in BUSINESS-CONTINUITY.md §4.

### 6.13 Seven-day rehearsal (B69)
`scripts/rehearsal/run.sh` runs models A, B and C three times each on disposable databases under a controlled clock (needs `faketime`). `RUNS=1 scripts/rehearsal/run.sh B` runs one model once. Evidence goes to `docs/execution/evidence/seven-day-*.json`, with ranges in `seven-day-summary.json`. Results and findings: SEVEN-DAY-REHEARSAL.md. `route.overran` (D-051) means a courier finished a route after its window while already committed to the next one: check the next route's pickup ETA and tell the merchant if it will be late.

### 6.14 Day close (B77) {#day-close}
- **Normal**: the worker closes each local day at 21:00 America/Chicago (setting `day_close_schedule`). The ops close card shows `source = scheduled`; WF20 then records `capacity_release` and the SAGE briefing.
- **Scheduler intervention** ("scheduled day close failed"): read `last_error` in the ops card's *Scheduled close attempts* table. Fix the cause (usually an unreconciled order or a database fault), then close the day manually from `/app/ops`. The manual close clears the intervention. The scheduler does not retry a dead day by itself.
- **Pause the scheduler**: set `day_close_schedule.enabled` to `false` (service role). The tick then reports `{enabled: false}` and closes nothing. Missed days are caught up for up to 7 days once it is re-enabled.
- **Settlement intervention** (finance): an order delivered before the last settlement pass plus 120 minutes of grace is still unsettled. Settle it (`settle_order`) or record why it is held. Nothing is settled automatically.

### 6.15 Provider reconciliation and invoices (B80) {#provider-reconciliation}
- **Normal**: the worker compares the provider's transaction list with what we received once a day after 06:00 America/Chicago, over 48 hours (`provider_recon_schedule`). The finance page shows runs and open findings. *In flight* means the provider sent the event less than 60 minutes ago (`provider_recon_delay_minutes`); that is not a finding.
- **Finding** (finance intervention): **missing**: confirm with the provider, then let the provider redeliver it through the webhook (never insert it by hand). **duplicate**: confirm whether the provider charged or paid twice; correct with a refund or journal adjustment. **delayed**: no money action; check the webhook path. **mismatched**: compare amounts. Our state is never forced to match; correct it through the governed RPCs. Then resolve the finding with a note.
- **Dead-lettered run** (`scheduler` intervention, finance): read `last_error` in `scheduled_job_runs`, fix the cause, then press *Reconcile with provider* on `/app/finance`. A later run clears the intervention.
- **Invoices**: issue per merchant and period from *Merchant invoices*. Issuing the same period again returns the same invoice. A wrong invoice is voided with a reason; the correction goes through the ledger and appears on the next invoice. Nothing is sent to the merchant automatically: they download it from their Statement card.
- **Fleet payouts**: a fleet payout is held while the fleet organization is not verified. Verify it from HQ, then *Release hold* and *Approve* on the payout row. Fleet drivers' route pay goes to the fleet; tips go to the driver.

### 6.16 Erasure lifecycle (B81) {#erasure}
- **Normal**: approving an erasure on `/app/privacy` pseudonymizes the records at once. It also queues one task for the identity-provider account and one per evidence file (*Erasure tasks*). The worker runs them every tick.
- **Held**: evidence stays while it is under legal hold, on an unfinished order or open case, or inside its retention window. The reason shows on the row, and the task resumes on its own when the hold ends. Do not remove a legal hold to speed up an erasure.
- **Dead** (`privacy` intervention, owner/admin): read *Last error*. Typical causes are provider credentials or an outage, or the evidence being on a different storage backend from the worker's. Fix the cause, then press *Retry* with a note (privileged session, audited).
- **Request attribution (L19)**: set `TRUSTED_PROXY` for the host before staging. Use `vercel` on Vercel, `hops:N` for N trusted reverse proxies, or `none` if there is no trusted proxy. A wrong value either collapses every client into one rate-limit bucket or trusts a spoofable header.

### 6.17 Merchant lifecycle, document expiry and support (B82) {#growth}
- **Legacy merchant** (pre-B67 conversion stuck in ONBOARDING): on `/app/crm`, *Record evidence for a legacy merchant*. Enter only what actually happened, in order (interviewed → interested → price accepted → pilot committed), each with its date and where the original is kept. Never reconstruct evidence from memory without a source; leave the stage missing instead.
- **Contract pause** (merchant owner/admin or platform owner/admin): *Contract pause* on the merchant page. Recurring dates in the window log `skipped_contract_paused` with the reason; ending the pause resumes from the next generated date. Already generated orders are not cancelled: cancel them individually if needed.
- **Document expiry (WF22)**: the worker captures reminders at 30/14/7/1 days (in-app; email is captured, not sent). At ≤ 7 days a `courier_documents` intervention (admin) asks for review: collect the renewed documents and record them with *verification* on the courier row. At expiry the courier is restricted automatically (`document_status = expired`) and cannot be offered work; reinstatement is always a person recording verified documents.
- **Support**: customer and merchant requests appear in *Support requests* on `/app/ops`. Reply in-app (nothing is emailed or texted in the pilot). Past the SLA (`support_sla_minutes`: 24 h normal, 2 h for damaged/missing) a `support` intervention (dispatcher) opens; it clears once answered. Damage or loss also follows §6 exceptions.

### 6.18 Founder unavailable (B83) {#continuity}
- **Planned absence**: on `/app/hq`, *Business continuity*, enter the hours and the reason, then press *Declare unavailable*. With a designated backup, they get an in-app request; watch for *Handover active* before leaving. Without one, new on-demand intake pauses at once. Tell your anchor merchants personally; nothing is sent automatically.
- **Backup**: on `/app/ops`, *Founder handover*, mark the four checklist items done, then *Acknowledge handover* within 60 minutes. Work the items assigned to you. For a hard stop (money, pricing, payouts, permissions, outreach, hosted changes), call the founder; the database refuses these anyway.
- **Not acknowledged / expired** (`continuity` intervention, critical or high): intake is paused. The founder restores on return; the backup cannot.
- **Return**: press *Restore operations* with a note. Read the summary: what the backup did, items opened and resolved, and pending work before and after.

### 6.19 Background jobs and outages (B103–B104) {#background-jobs}
- **A job keeps failing** (`scheduler` intervention, `timer_failing`): open `/app/health`, *Background jobs*, and read the error. Fix the cause (a missing key, a changed function, a lock). The job runs again on the next tick and the item closes by itself.
- **"lock timeout" or "statement timeout"**: something else holds the table, usually a manual session or a long migration. End that session; do not raise the limits first.
- **Outage recorded** (`worker` intervention, `worker_outage`): processing has already resumed. Check what waited (offers that expired, notifications, the day close), then resolve the item with what happened. It does not reopen.
- **Workflow tracking behind** (`workflow` / `tracking`): deliveries are not affected. Read the error on `/app/health`; once the cause is fixed the worker replays the missing steps in order.

### 6.20 Connections and automatic dispatch (B106–B115) {#connections}

- **Stop something now:** Settings → the switch → *Turn off*. Automatic dispatch also has a stop button at the top of Operations. Offers already sent stay valid until they expire.
- **Automatic dispatch is on but nothing is offered:** Operations shows the reason (hours, limits, an open critical alert). A route above the pay limit is listed as waiting for you.
- **A message did not arrive:** Settings → *Latest messages* shows its status and the provider's reason; texts that may have gone out are never repeated.
- **A provider event does not fit** (amount, currency, dispute, payout taken back): it becomes an intervention for finance and changes nothing. Correct it at the provider, then in Finance.
- **Replacing a payment webhook secret:** put the new one after the old one, separated by a comma, restart, then remove the old one.
- **Outside monitor:** call `GET /api/uptime` every five minutes with `Authorization: Bearer <UPTIME_SECRET>`; alarm on anything but 200.

### 6.21 Delivery times, late orders, courier hours and merchants' systems (B116–B125) {#promises}

- **Before turning on *Delivery times we can keep*:** couriers must have hours published for the next three days (*Courier hours*). Without them every booking is refused.
- **Merchants are refused although couriers are free:** Settings → *Deliveries one courier can make*. Raise it only when the weekly report shows deliveries on time.
- **An order is listed under *May be late*:** "No courier yet" → *Plan for free couriers*, which also holds and offers the route. "Carried: earns too little for now" means it would lose money alone, or *Act before an order is late* is off; offer it with another order or agree a later time. "Has not started" or "running behind" → call the courier. It leaves the list by itself.
- **A courier gives a shift back:** the place opens again at once; orders already booked for those hours stay booked. Look at *Courier hours* for that day.
- **A merchant's system hears nothing:** the merchant opens *Connect your system* → *Latest updates* for the answer we got. After eight failed tries updates pause; *Send again* sends what was missed in the last week, in order.
- **A merchant's key leaked:** the merchant turns it off on the same page; it stops at once. To stop all merchants: Settings → *Merchants' own systems* → *Turn off*.
- **`WEBHOOK_SIGNING_KEY` is changed:** every merchant's signing secret changes with it. Tell them first; they copy the new one from their page.
- **A difference with the payment provider:** Finance → *Open provider findings*. *Record it* when the payment is ours and the event was lost; otherwise *Resolve* with what was checked. Never send a payout again by hand while a finding for it is open.
- **Text replies:** give the text provider the address `/api/webhooks/twilio` for incoming messages.

### 6.22 The pilot day: go or no-go, rescues, sign-up (B126–B135) {#pilot-day}

- **Every morning:** *Today* → read the eight checks → *Go today* or *No-go*. Going against a "stop" needs a full sentence. A no-go pauses new orders; booked ones go on.
- **New orders are paused and you did not do it:** *Today* names the limit. Limits open again after 15 minutes when everything is fine; *Go today* opens at once. Change the numbers in Settings → *Limits that pause new orders*. A pause set by you is never lifted by the limits.
- **A courier cannot go on:** they press *I cannot finish this route*. If they cannot, Operations → the route → *Courier cannot go on*, with a meeting place. *Routes that were stopped* shows who was asked. Nobody says yes: call couriers, or collect the parcels yourself as a courier. Never mark them delivered or send them back to the shop without having them.
- **A courier does not answer about one more order:** it ends after five minutes and the order is planned as usual.
- **A merchant is often late:** Operations → *Long waits at pickup*. Talk to them before changing their times.
- **A merchant applied:** *Merchant CRM* → *Applications*. Call first, write what you checked, *Approve*, and send the link yourself. It works for seven days.
- **Suggestions from real days:** *Weekly report* → *Plan and real days*. Speed and door time make a draft; compare prices and courier pay in Settings before you put it in force.
- **Before turning on *Prices by delivery time*:** turn on *Delivery times we can keep* first. Tell merchants: their prices change with the time they choose.

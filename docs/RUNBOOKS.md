# Runbooks and SOPs

Status: **drafts**. Nothing here has been rehearsed (readiness R12), and hosted steps cannot run until BLK-001 clears. Steps that touch hosted systems need explicit founder approval.

## 1. Deployment (future, hosted)
1. **Preconditions:** BLK-001 cleared; R06/R25/R27 resolved; founder approval recorded.
2. **Reconcile the hosted schema.** Dump the hosted schema, diff it against `supabase/migrations`, and resolve the drift on a Supabase branch. Never resolve drift directly on production.
3. **Apply migrations** to a staging branch in timestamp order, then run `scripts/db-test.sh`-equivalent checks plus G01–G20 against staging (R09).
4. **Configure the app runtime** (Vercel or Railway, free/low tier):
   - set the `.env.example` variables, with secrets held in the platform secret store;
   - `AUTH_MODE` must be the hosted adapter, never `local`;
   - `APP_ENV=staging|production`.
5. **Deploy the outbox worker** (`npm run worker`) as one long-running process, with dead-letter alerting (R11).
6. **Rollback:**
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

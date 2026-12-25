# Persona workflows (B58 audit, closed in B70)

Every visible control calls a database command through a server action. The database enforces the permission (RLS or a security-definer guard), and the page reads the result back.

**Status key:**
- **E2E:** driven through the UI in Playwright.
- **INT/SQL:** command verified below the UI.
- **PARTIAL:** some of the workflow is missing.
- **NOT_IMPL:** not built.
- **BLOCKED:** needs an external provider or decision.

Territory operator mode stays **disabled** (D-003). The workspace explains this and offers no commercial action (`/app/disabled`, E2E x-personas).

## Controls added in B58/B70

Before B58, each of these commands existed in the database with no persona surface.

| Persona | Control (page) | Command | Persistent result read back | Evidence |
|---|---|---|---|---|
| Merchant owner/admin | Invite user (`/app/merchant` Team) | `create_invitation` | Row "pending", then "accepted" | E2E workspace-controls #1 |
| Merchant owner/admin | Revoke invitation | `revoke_invitation` | Row "revoked" | E2E #1 |
| Invitee | Accept an invitation (`/app/disabled`) | `accept_invitation` | Workspace appears; a viewer cannot write; the code is single use; the wrong account is refused | E2E #1 |
| Merchant | Recurring schedule: create, pause (start date required), resume | `upsert_recurring_schedule`, `pause_recurring_schedule` | Row v1 with days and window; "paused A → B"; "active" again | E2E #2. Generation itself: B67 SQL/INT |
| Merchant | Dispute a delivered or settled order | `transition_order(…, 'disputed')` | Finance dispute queue, then "closed" | E2E #5 |
| Customer | Cancel before pickup | `transition_order(…, 'cancelled')` (actor = customer) | Row "cancelled" | E2E #3 |
| Customer | Report an issue after delivery | `transition_order(…, 'disputed')` | Finance dispute queue | state machine SQL (B05) |
| Customer | Notification preferences (email, SMS, quiet hours) | `set_notification_preferences` | Values survive a reload | E2E #3 |
| Courier | Screening consent, then the simulated result; withdraw | `request_screening`, then the simulated adapter `record_screening_result` (local/CI only), `withdraw_screening_consent` | Result is labelled SIMULATED_CLEAR. On staging no provider answers (BLK-004) | E2E #4 |
| Courier | Payout status, including the hold reason | `payout_instructions` (own rows, RLS) | "held", then "approved" | E2E #4 |
| Finance | Courier payouts: release hold, approve | `release_payout_hold`, `approve_payout`; list via `finance_payout_queue()` (B70; profiles stay self-read) | Release is refused until screening is valid; then eligible, then approved | E2E #4, SQL 99_b70 |
| Finance | Resolve dispute (release, or refund up to the price) | `resolve_dispute` | Order closed; refund posted; trial balance balanced | E2E #5 |
| Finance | Provider events needing review | `resolve_provider_event` | Leaves the queue. Entry point: the signed webhook route | E2E #6 |
| Operations | Cancel an unassigned route | `cancel_route_plan` | The order is ready to plan again | E2E #7 |
| Operations | Reassign an assigned, not-started route | `reassign_route` | Re-offered on the next dispatch | SQL (B09). The UI form is wired; E2E not yet |
| Operations | Operating-day close (WF20) | `close_operating_day` | Close row with reconciled flag; the button is disabled once closed | E2E #7 |

**Defect found by the E2E (fixed):** the database treats an empty pause start as "resume". The first UI let a merchant "pause" with no dates, and showed a success message while nothing paused. The pause now requires a start date, and Resume is a separate command.

## Persona capability coverage

| Persona | Covered (control → command) | Gaps |
|---|---|---|
| HQ / founder | Command center, economics, simulator, network, agents (enable, review, run), CRM, readiness and gates, health (alerts, dead letters, retention), workflows (requeue), audit, interventions (ack, resolve) | Organization verification, courier status/verification, pricing-policy activation and founder targets exist as commands without UI (`set_organization_verification`, `set_courier_status`, `activate_pricing_policy`, `set_founder_targets`): PARTIAL |
| Operations | Plan, offer, cancel, reassign, recovery, return assessment, exceptions, housekeeping, day close, workflows, health | `assign_intervention` (ownership) has no UI: PARTIAL |
| Merchant | Orders, quotes, CSV bulk, tracking links, statement CSV, recurring, team invitations, disputes, onboarding status, feedback, order correction, address book, dates to skip, delivery PIN, updates and support (B86–B95) | Invoice documents (WF16): NOT_IMPL. Member role change and removal (`set_member_role`, `remove_member`) have no UI: PARTIAL |
| Customer | Coverage, request and quote, cancel, issue report, saved addresses, preferences, in-app updates, privacy export and erasure | Online payment: BLOCKED (BLK-003) |
| Recipient | Scoped tracking (no PII), feedback, a note for the courier (`/track/[token]`, B91) | Changing the address or time: by asking the merchant |
| Courier | Profile, availability, transparent offers, accept/reject, custody steps, offline evidence, PIN, failure, release, earnings, payouts, screening | Navigation hand-off is off by default (`DIRECTIONS=google\|apple` turns it on; the address can always be copied); document renewal (WF22): NOT_IMPL |
| Fleet | Courier readiness and routes (read-only) | Driver and vehicle registry, capacity submission, statements and payouts: NOT_IMPL (L24, B72/B80) |
| Finance | Settle, return settlement and billing, adjudication, batches, reconcile, tips, fixed costs, journal export, payouts, disputes, provider review | Refund outside disputes, adjustments and reversals (`post_adjustment`, `reverse_entry`) have no UI: PARTIAL |

## Per-workspace checks

| Check | Evidence |
|---|---|
| Navigation, direct URL entry, refresh, five viewports, axe WCAG 2.2 AA, overflow, keyboard | E2E x-personas (14 workspaces × 5 viewports; Chromium locally, Firefox/WebKit in CI) |
| Per-route authorization | `route-guard-coverage.test.ts` (B48), E2E pilot "merchants cannot open HQ" |
| Validation failures surface the guard's real message | `act()` wrapper; E2E asserts error flashes (wrong invitee, released hold before screening, reused code) |
| Data persistence | Each E2E above reads its result back from a fresh page load |

There are no fake success states. Every message is returned after the command commits, and an error flash carries the database's message.

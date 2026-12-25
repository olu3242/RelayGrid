# Release notes

## B86–B95 (daily operations; local/CI scope)

- **Phones (B86):** sign-out and organization switching work at phone width.
- **Recurring (B87):** generated orders are priced by the worker; dates can be skipped from the merchant page.
- **Courier (B88):** each stop shows the contact, phone, package count, instructions and the recipient's note. Directions button is off by default.
- **Orders (B89):** a booked order can be corrected before routing; an expired quote is priced again on Confirm instead of leaving a dead end.
- **Address book (B90)**, **recipient note, shareable and revocable links, PIN from a secure source (B91)**, **customer requests confirmed by Operations (B92)**, **merchant updates and support (B93)**.
- **Recovery (B94):** reschedule times are San Antonio time, not the server's; a corrected address without coordinates is looked up instead of becoming 0, 0; a courier can record the hand-back that a redelivery needs. A missing identity-provider key no longer stops the worker's heartbeat, alerts and notifications.
- **Proof (B95):** `npm run test:launch` runs a second day from an empty database with the real worker process. Not proven: a hosted Supabase project and a live geocoder.
- **Deployment:** one additive migration (`20261231050000`), one optional variable (`DIRECTIONS`).

## B56–B70 (PR olu3242/RelayGrid#4, draft; local/CI scope)

- **Automation:** all 8 agents subscribed to real business events (B64); Workflow OS WF01–WF25 with monitor/requeue (B65); recurring orders and the merchant pipeline on worker timers (B67); generated automation inventory and coverage report (B56, B70).
- **Money (simulated only):** settlement → screened, human-approved payouts (B66); provider callback inbox with parking, replay and refund reversal (B66); database-authoritative courier floors (B61).
- **Reliability:** per-file integration databases and a silent event-loss fix (B57); interventions, failure injection, backup drill, local load/soak (B68).
- **Logistics:** OSRM adapter verified on a synthetic graph; far snaps never count as road measurements (B60); density before/after (B62); founder scenario grid (B63).
- **Rehearsal:** seven-day models A/B/C × 3 runs; three defects fixed (capacity overrun, returns flagged unreconciled, re-escalation) (B69).
- **Personas (B70):** invitations through acceptance, recurring schedules, disputes, customer cancel and preferences, courier screening and payouts, finance payouts, disputes and provider review, ops route cancel/reassign and day close; `finance_payout_queue()`.
- **Readiness:** R51–R70 (all NOT_TESTED), G51–G80 (27 passed, 3 partial); hosted read-only verifier prepared (BLK-001 still blocked).
- **Not done:** see KNOWN-LIMITATIONS L19–L33 and FINAL-REPORT-B56-B70 §36.

## B21–B35 (PR olu3242/RelayGrid#3, draft; local/CI scope)

### Database
Eight new forward-only migrations on top of the B04–B20 baseline:

| Migration | Contents |
|---|---|
| `20261218000000` | recovery and return billing |
| `20261218010000` | founder economics |
| `20261219000000` | routing quality, evidence, payments/payouts/screening, notifications, agent routes and budgets |
| `20261220000000` | offline sync |
| `20261220010000` | identity events |
| `20261220020000` | reliability |
| `20261220030000` | readiness gates |
| `20261220040000` | merchant statements |

`scripts/upgrade-test.sh` proves the upgrade path from baseline `76da1e2` with every baseline row preserved.

### App
- **Hosted auth (fail-closed):** sign-in, refresh, recovery, password, MFA enrolment and challenge, org switching.
- **Courier PWA:** offline queue, service worker, sync states, conflicts, sign-out cleanup.
- **System health console**, plus `/api/health` and `/api/ready`.
- **Readiness gates panel.**
- **Exports:** merchant statements and the journal export.
- **Central route guard.**
- **Disabled-workspace page.**
- **Accessibility fixes:** labelled inputs, focusable scroll regions, reduced motion, mobile overflow.

### Operations
- structured JSON logs with correlation ids;
- worker heartbeats;
- 13 alert rules;
- dead-letter requeue;
- backup/restore drill;
- 11 runbooks.

### Tests at this release

| Suite | Result |
|---|---|
| SQL | 532 assertions |
| Unit | 143 |
| Integration | 61, including the G49 operating day |
| E2E | 20 in Chromium; the persona suite also runs in Firefox and WebKit in CI |

The backup drill and the upgrade-path test also pass.

### Not included (authorization)
None of the following are in this release:
- production deploy;
- hosted database changes;
- real orders, dispatch, payments, payouts or screening;
- external communications;
- paid services;
- inference spend;
- territory sales;
- merge.

## B04–B20 (PR olu3242/RelayGrid#2)
See KNOWN-LIMITATIONS.md (release notes section) and `docs/execution/B04-B20-MASTER-PLAN.md`.

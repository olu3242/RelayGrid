# Release notes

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

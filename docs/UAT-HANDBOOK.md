# RelayGrid — Human UAT Handbook (B34)

Automated persona, accessibility and end-to-end tests are **not** human UAT. This kit is for people to run. A scenario counts as
human-certified only when a named tester records PASS with evidence below. Nothing in this repository marks a UAT row as
passed automatically.

## 1. Environment

| Item | Value |
|---|---|
| Build | the commit SHA under test (`git rev-parse HEAD`) |
| Start | `npm ci && npm run build && scripts/with-db.sh npx next start -p 3100` (local seeded DB, `AUTH_MODE=local`) |
| Data | synthetic seed only (`supabase/seed/local_demo.sql`). Never enter real customer, courier or payment data. |
| Hosted staging | BLOCKED (BLK-001, D-hosted-deferred). Repeat this kit on staging once it exists. |
| Devices | at least one Android phone (Chrome), one iPhone (Safari), one laptop (Chrome or Firefox) |
| Assistive tech | at least one pass with a screen reader (VoiceOver or TalkBack) and one keyboard-only pass |

## 2. Accounts (synthetic)

| Persona | Sign-in | Lands on |
|---|---|---|
| Platform HQ (owner) | hq@relaygrid.test | /app/hq |
| Founder | hq@relaygrid.test → Founder | /app/founder |
| Operations dispatcher | ops@relaygrid.test | /app/ops |
| Finance | finance@relaygrid.test | /app/finance |
| Merchant dispatcher | dispatch@alamo-florist.test | /app/merchant |
| Merchant owner | owner@alamo-florist.test | /app/merchant |
| Courier (platform) | eve@couriers.test | /app/courier |
| Courier (fleet) | ezra@couriers.test | /app/courier |
| Fleet owner | owner@mission-fleet.test | /app/fleet |
| Customer | customer@example.test | /app/customer |
| Disabled territory operator | operator@territory-partner.test | /app/disabled |

## 3. Scenarios

Record every row. Status is one of PASS, FAIL, BLOCKED or NOT_EXECUTED. "PASS" needs an evidence reference (a screenshot or
recording path, plus the order or route id).

| # | Persona / device | Task | Expected | Status | Tester | Date | Evidence | Notes |
|---|---|---|---|---|---|---|---|---|
| U01 | Merchant / laptop | Create an order, quote it, book it | Quote shows the price-policy version; the booked order appears in the list | NOT_EXECUTED | | | | |
| U02 | Merchant / laptop | Upload a CSV batch with one bad row | Good rows import; the bad row is reported with a reason; nothing is silently dropped | NOT_EXECUTED | | | | |
| U03 | Ops / laptop | Plan a route, offer it to a courier | Route shows its quality class and economic status; the offer appears for the courier | NOT_EXECUTED | | | | |
| U04 | Courier / phone | Accept the offer and run pickup → delivery with proof | Every step is confirmed; the proof is attached; the courier net is shown excluding tips | NOT_EXECUTED | | | | |
| U05 | Courier / phone | Airplane mode, take two steps, reload, then reconnect | The steps show "on device · not yet confirmed" and then sync exactly once; no duplicate custody events | NOT_EXECUTED | | | | |
| U06 | Courier / phone | Take an offline step on an order that ops put on hold meanwhile | A CONFLICT is shown with a plain explanation; the step is not applied | NOT_EXECUTED | | | | |
| U07 | Courier / phone | Sign out with pending offline items | A warning is shown first; after sign-out no queued data remains on the device | NOT_EXECUTED | | | | |
| U08 | Customer / phone | Open the tracking link | Shows coverage and status only; no courier identity beyond what policy allows | NOT_EXECUTED | | | | |
| U09 | Finance / laptop | Review the ledger and reconciliation | Ledger is balanced; simulated values are labelled "simulated" | NOT_EXECUTED | | | | |
| U10 | HQ / laptop | Review agent escalations and approve or reject one | The decision is recorded with a reviewer and a note; no agent acts without review where review is required | NOT_EXECUTED | | | | |
| U11 | Ops / laptop | Open System health and acknowledge an alert | The alert needs a note; the acknowledgement is audited | NOT_EXECUTED | | | | |
| U12 | Founder / laptop | Change the income target ($3k / $5k / $6.5k / $8k / $10k) | Break-even and required volume update; this is shown as a target, not an achievement | NOT_EXECUTED | | | | |
| U13 | Merchant / laptop | Open /app/hq or /app/finance by URL | "This workspace is not available to you"; no data is shown | NOT_EXECUTED | | | | |
| U14 | Territory operator / laptop | Sign in | The disabled-workspace page explains D-003; no operational data is shown | NOT_EXECUTED | | | | |
| U15 | Any / keyboard only | Complete U01 with the keyboard only | Every control is reachable; focus is always visible | NOT_EXECUTED | | | | |
| U16 | Any / screen reader | Complete U04 with VoiceOver or TalkBack | Every step and its status are announced; buttons have names | NOT_EXECUTED | | | | |
| U17 | Any / OS reduced motion | Browse with reduced motion on | No entrance or transition animation plays | NOT_EXECUTED | | | | |
| U18 | Merchant / laptop | Return billing: a failed delivery the customer caused | The charge follows the D-020 responsibility class shown on the order | NOT_EXECUTED | | | | |

## 4. Defect logging

For each FAIL, record: the scenario number, the device and browser, the steps, the expected and actual results, a screenshot, the
order or route id, and a severity:
- S1: blocks the pilot
- S2: workaround exists
- S3: cosmetic

Open an issue on the repository with the label `uat`. An S1 or S2 blocks the UAT GO decision (see PILOT-READINESS R31–R50).

## 5. Sign-off

UAT is GO only when all of the following hold:
1. U01–U18 are PASS on at least one phone and one laptop.
2. U15–U17 are PASS.
3. No S1 or S2 defect is open.
4. The sign-off below names the tester, the date and the commit SHA.

The automated suites (`tests/e2e/x-personas.spec.ts` and the evidence in `docs/execution/evidence/e2e-personas-*.json`) are
supporting evidence only.

| Role | Name | Date | Commit | Decision |
|---|---|---|---|---|
| UAT lead | | | | |
| Founder | | | | |

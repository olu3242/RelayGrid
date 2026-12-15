# Gap closure register (L1–L12, BLK-001..BLK-006)

Every limitation keeps its identifier.
- **"Engineering closed"** means the code path exists and is tested locally or in CI.
- **"Closed"** means the closure condition below is met. Most closure conditions need hosted, real-world or human evidence, which this branch cannot produce.

## Limitations

| ID | Limitation | Engineering closure (this program) | Implementation owner | Verification plan | Closure condition | State |
|---|---|---|---|---|---|---|
| L1 | Hosted authentication and MFA | B22 adapter: fail-closed configuration, JWT verification, session gate, MFA enrolment and challenge, recovery, refresh, org switching, identity events | Engineering | UNIT supabase-auth (9), env-auth-mode (3); INT G21–G23 against a GoTrue double; SQL 96 | G21–G23 pass against hosted Supabase Auth on staging; R02 PASS (staging) | Engineering closed; BLOCKED_EXTERNAL (BLK-001) |
| L2 | Approximate routing distances | B23 quality classes on every route; OSRM adapter (no-cost, self-hostable); approximate never presented as verified; pay basis never lowered by provider | Engineering | UNIT routing-adapters (7); INT G24 | R31 PASS with staging evidence from a configured provider | Engineering closed; provider not deployed |
| L3 | Local-only evidence storage | B26 storage adapters (local FS and Supabase Storage), private objects, signed short-lived links, resumable upload, checksum verification | Engineering | UNIT storage-adapters (8); SQL 90; INT G29; backup drill evidence check | R33 PASS on staging with a private bucket | Engineering closed; BLOCKED_EXTERNAL (BLK-001) |
| L4 | Simulated payments, payouts, screening | B28 provider seams: signed-webhook verification, state machines, duplicate-callback idempotency, failed-payout recovery; screening never shown as completed when simulated | Finance / Engineering | UNIT payments-adapters (4); SQL 90; INT G36–G38 | R45 and R46 PASS against contracted provider sandboxes | SIMULATED; BLOCKED_EXTERNAL (BLK-003, BLK-004) |
| L5 | Capture-only notifications | B31 templates, consent and opt-out, duplicate prevention, delivery log; mode stays `capture` | Operations | SQL 90; INT G39 | R47 PASS with a provider sandbox and an approved consent policy | Engineering closed; NO-GO external comms |
| L6 | Simulated AI agents | B30 inference adapter with instruction versions, budgets, event matrix and deterministic fallback; no model id in code (`INFERENCE_MODEL` env) | Engineering | UNIT inference-adapter (8); INT G40–G42 | R29 and R48 PASS after a recorded evaluation with an approved spending budget | Engineering closed; live mode NOT_TESTED |
| L7 | No offline courier app | B25 PWA: manifest, service worker, IndexedDB queue, seven sync states, 72 h window, exactly-once replay, conflicts, sign-out cleanup | Engineering | UNIT offline-queue (7); SQL 95; INT; E2E G27/G28 in a real browser | R32 PASS (CI) plus UAT U05–U07 on real phones | Engineering closed; VERIFIED_CI; human NOT_TESTED |
| L8 | Undecided return billing | B29 responsibility classes A–F, merchant agreement terms, return-billing-v1 policy (D-020 resolved as responsibility-based) | Founder | SQL 70 (G32–G35) | R35 PASS (CI) plus counsel review of merchant terms (R21) | Engineering closed; legal review open |
| L9 | Accessibility, mobile, performance unverified | B34 persona suite: 9 personas × 5 viewports, axe WCAG 2.2 AA tags, overflow, keyboard, reduced motion, navigation timing; Firefox and WebKit in CI; UAT kit | Engineering | E2E x-personas; evidence `docs/execution/evidence/e2e-personas-*.json` | UAT-HANDBOOK U15–U17 PASS with assistive technology; no load test yet | Automated VERIFIED_CI; manual NOT_TESTED |
| L10 | Failed-order replanning kept route link | B27 detach after custody resolution; partial multi-stop completion | Operations | SQL 70; INT G30, G31 | R34 PASS (CI) | Engineering closed; VERIFIED_CI |
| L11 | Conflicting operating-expense assumptions | B32 versioned financial assumptions with one active version; propagation test | Founder | UNIT founder-economics (G47); SQL 80 | R43 PASS against real invoices | Engineering closed; real invoices NOT_TESTED |
| L12 | Missed route economic targets | B24 density policy and revalidation; benchmark shows profit $3,819.93 → $5,515.70, 2.19 → 2.58 deliveries/h, deadhead 27% → 13% (simulated) | Founder / Operations | UNIT founder-economics (G25); SQL 70 (G26) | R38–R41 PASS on real routes; ≥ 3 deliveries/h is still unmet in simulation | Partially closed: deadhead target met in simulation, deliveries/h not met; real routes NOT_TESTED |

## External blockers

| ID | Blocker | What was done without it | Remaining unblock | Readiness items held |
|---|---|---|---|---|
| BLK-001 | Supabase hosted access ("permission denied") | Auth and storage adapters, upgrade-path test from the B04–B20 baseline, backup/restore drill on disposable clusters | Restore access, then diff the hosted schema against `supabase/migrations` and apply on a branch | R02, R03, R06, R07, R09, R25–R28, R31, R33 |
| BLK-002 | Independent security, legal and insurance review | Automated security suites; documented terms needing review | External reviewers | R19, R21, R23 |
| BLK-003 | Payment and payout providers | Provider seams and simulated provider with signed webhooks | Choose providers; test-mode keys in the secret store | R14, R15, R45 |
| BLK-004 | Background-screening provider | Screening checks with `simulated` never shown as completed | Contract a provider (sandbox first) | R17, R46 |
| BLK-005 | Return billing policy | **Resolved in engineering** as responsibility-based billing (D-023 supersedes D-020); merchant terms still need counsel | Counsel review (BLK-002) | R35 (CI), R21 |
| BLK-006 | Merchant pricing validation | Pricing v2 remains a hypothesis; merchant discovery materials (no outreach) | Founder-led conversations: 10 interviews, 3 commitments, 3 price conversations | R16, R36, R37 |

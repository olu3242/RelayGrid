# RelayGrid B21–B35: final execution report

| | |
|---|---|
| Date | 2026-12-15 |
| Branch | `claude/relaygrid-b21-b35` |
| PR | https://github.com/olu3242/RelayGrid/pull/3 (draft, stacked on PR #2) |
| Scope | local and CI |

**Evidence classes used in this report:**

| Class | Meaning |
|---|---|
| implemented | code exists |
| locally verified | the test ran on this machine |
| CI-verified | the GitHub Actions jobs ran it |
| simulated | synthetic provider, data or model |
| hosted | Supabase / staging (none) |
| real-commercial | real merchants or money (none) |
| human-certified | a named person signed off (none) |

No single completion percentage is given.

## 1. Executive summary

**Built.** All fifteen batches are implemented, in eight forward-only migrations. Real-browser offline sync, a fail-closed hosted-auth adapter and reliability tooling are in place, along with:
- a persona accessibility suite;
- readiness gates;
- a full synthetic operating day.

**Hosted, commercial and human work.** None has been done or claimed. The hosted Supabase project is still inaccessible (BLK-001, re-checked today: "permission denied"). Every GO/NO-GO gate is recorded NO-GO.

**Engineering defects.** None open. The WebKit horizontal overflow on `/app/economics` was found by the cross-browser suite and fixed in `e3e220e`. CI is fully green on that commit (§18, §28).

## 2. B21–B35 implementation matrix

See `IMPLEMENTATION-REGISTER.md` (B21–B35 section). In summary:

| Batches | Implemented | CI-verified | Simulated |
|---|---|---|---|
| B22–B27, B29, B33 | yes | yes | — |
| B28 | yes | yes | provider |
| B30 | yes | yes | deterministic fallback |
| B31 | yes | yes | capture-only |
| B32 | yes | yes | outputs |
| B34 | yes | yes (Chromium, Firefox, WebKit) | — |
| B21, B35, G49 | yes | locally verified; CI run on the final pushes | — |

## 3. B01–B20 outstanding requirement reconciliation

`REQUIREMENT-TRACEABILITY.md` lists every requirement group B01–B20 with all 13 fields. No group was dropped.
- **Closed here:** merchant statements and accounting export (previously DB-only).
- **Still open, external:** hosted identity, providers, counsel, and merchant validation.

## 4. L1–L12 closure matrix

`GAP-CLOSURE-REGISTER.md`:
- **Engineering-closed:** L1, L2, L3, L5, L6, L7, L8, L10, L11.
- **Simulated:** L4.
- **Automated only, with manual testing open:** L9.
- **Partially closed:** L12 (deadhead met in simulation; 3 deliveries/h not met).

Final closure of most items needs hosted or real evidence. New limitations L13–L18 are in `KNOWN-LIMITATIONS.md`.

## 5. BLK-001 … BLK-006

| ID | Status |
|---|---|
| BLK-001 | **open** (re-checked 2026-12-15) |
| BLK-002 | open |
| BLK-003 | open |
| BLK-004 | open |
| BLK-005 | **resolved in engineering** (D-023); counsel still needed |
| BLK-006 | open (no merchant conversations recorded) |

New dependencies DEP-007 to DEP-010 are recorded (testers, backup operator, inference budget, routing provider).

## 6. Decision register

D-001 to D-022 are preserved. The founder's choices were recorded on two existing decisions:
- D-015: agent names are now accepted (they were proposed).
- D-020: superseded by D-023.

New decisions D-023 to D-031 cover:
- return billing;
- routing quality;
- offline sync;
- fail-closed auth;
- readiness provenance and gates;
- the route guard;
- reduced motion;
- targets;
- the inference model and budget.

## 7. Database migration inventory

There are 23 migrations in total: the 16 baseline migrations (byte-identical to `76da1e2`, unchanged) plus these seven, applied in order:

| Migration | Contents |
|---|---|
| `20261218000000_b27_b29_recovery_return_billing` | |
| `20261218010000_b32_founder_economics` | |
| `20261219000000_b23_b31_adapters` | |
| `20261220000000_b25_offline_sync` | |
| `20261220010000_b22_identity_events` | |
| `20261220020000_b33_reliability` | |
| `20261220030000_b35_readiness_gates` | |
| `20261220040000_b21_statements` | |

Upgrade-path check: `scripts/upgrade-test.sh` (CI) verifies that the baseline rows are preserved.

## 8. Exact automated test counts (locally verified)

| Suite | Result |
|---|---|
| SQL | 532 assertions, 0 failing files |
| Unit | 143 / 143 |
| Integration | 61 / 61 |
| E2E, Chromium | 20 / 20 |
| E2E, CI Firefox persona suite | 10 / 10 |
| E2E, CI WebKit persona suite | 10 / 10 |

The backup drill and the upgrade path both report ok. Per-file counts are in `TEST-EVIDENCE.md`.

## 9. Failed, skipped and blocked tests

| Kind | Details |
|---|---|
| **Failed** | none at `e3e220e`. Historical: WebKit › Founder overflow at 360/390 px, failing from `b256657` until fixed in `e3e220e` |
| **Skipped** | none |
| **Not executed locally** | Firefox and WebKit (binaries not installed; CI only) |
| **Blocked** | every hosted scenario: G21–G23 against real Supabase Auth, R-items needing staging or production |

No tests were deleted or weakened. Two SQL assertions in `60_b13_b20` were tightened for B35 (TEST-EVIDENCE).

## 10. G01–G50 golden scenarios

`GOLDEN-SCENARIOS.md`:
- **G01–G20:** as recorded in B20.
- **G21–G50:** all PASSED within their stated scope:
  - local/CI;
  - simulated: G25, G36–G38, G45, G46;
  - capture-only: G39;
  - contract-only: G21–G23.

No scenario is hosted or human-certified.

## 11. R01–R50 readiness

**In the database: 0 PASS.** All 50 items are NOT_TESTED; nothing is auto-converted.

Engineering assessments (`PILOT-READINESS.md`):

| Range | PASS | FAIL | BLOCKED | NOT_TESTED |
|---|---|---|---|---|
| R01–R30 | 6 (local) | 0 | 10 | 14 |
| R31–R50 | 4 (CI) | 1 (R41 density, in simulation) | 2 | 13 |

## 12. Authentication verification

**Contract-verified (CI):**
- fail-closed configuration;
- HS256 and ES256/RS256 (JWKS) JWT verification: aud, role, exp;
- session gate refusing suspended users;
- MFA enrolment and challenge;
- recovery, password and refresh;
- org switching with audit;
- identity events.

All of this ran against a GoTrue HTTP double (G21–G23). It has **not** run against hosted Supabase Auth (BLK-001).

## 13. Road-routing verification

Every route records its quality class. The OSRM adapter and fallback were verified with a double (G24). No provider is deployed, so all real planning distances remain **APPROXIMATE** and are labelled that way (D-024).

## 14. Offline courier verification

CI-verified in a real Chromium browser:
- G27: offline steps, reload, reconnect, exactly-once replay.
- G28: a conflict after reassignment or hold, never applied.
- Sign-out data cleanup.

Field testing on real phones has not been done (UAT U05–U07).

## 15. Private evidence storage verification

Locally verified with the local store:
- private objects;
- signed links (300 s);
- resumable upload;
- checksum;
- legal hold;
- retention candidates (G29, SQL 90).

The backup drill verifies evidence references after restore. No hosted bucket exists.

## 16. Provider integration results

Payments, payouts and screening are **simulated**: signed webhooks, idempotent duplicates, failed-payout recovery, and screening never shown as completed (G36–G38). Notifications are capture-only (G39). No sandbox account was created; that is a paid or vendor commitment and is NO-GO.

## 17. AI workforce execution evidence

Eight governed agents with an event matrix, instruction versions, budgets, kill switch and forbidden-action denial (G40–G42, G18). Runs use the **deterministic fallback**. No inference calls were made and no spend occurred. The model is taken only from `INFERENCE_MODEL`.

## 18. Accessibility and performance results

**Chromium (local and CI):**
- 9 personas × 5 viewports = 45 checks, all ok;
- 0 axe violations of any impact (wcag2a/2aa/21a/21aa/22aa);
- 0 px overflow;
- keyboard focus and reduced motion pass;
- DOMContentLoaded median 46 ms, max 261 ms (local, single user).

**Firefox (CI):** 10/10.

**WebKit (CI):** 10/10 at `e3e220e`. Root cause: WebKit counts a `<select>`'s longest option text ("Historical synthetic seed … (active)") toward its parent label's scroll width, even with `overflow: hidden` on the select. That made the page 493 px wide at 360/390.

The fix, in `globals.css`:
- `label:has(> select) { overflow-x: clip }`;
- an inset focus ring on selects, so it is never clipped;
- labels become flex columns.

The persona diagnostic now names the innermost unclipped overflow source.

**Not done:** manual assistive-technology testing and load testing.

## 19. Founder profitability reconciliation (SIMULATED)

| Item | Result |
|---|---|
| Break-even | about 12 deliveries/day |
| 50/day claim | does **not** hold: operating profit $4,539.63; founder economic income $4,667.34 |
| $6,500/month target (D-030) | needs about 50 deliveries/day across about 9 merchants |
| Founder-only operation (A) | cannot reach the target (G45) |

## 20. Courier compensation analysis (SIMULATED)

| Measure | Simulated result | Target |
|---|---|---|
| Net per hour, excluding tips | ≥ $20 in every scenario (default $21.96) | ≥ $20 |
| Deliveries per hour | 2.19 baseline, 2.58 with density | ≥ 3 (**not met**) |
| Deadhead | 27% baseline, 13% with density | ≤ 20% (met with density) |

Floors are enforced in the database. The $2/5 mi regression (G06) is still rejected.

## 21. Merchant acquisition requirements

| Requirement | Target | Recorded |
|---|---|---|
| Interviews | 10 | 0 |
| Price conversations | 3 | 0 |
| Written commitments | 3 | 0 |
| Anchor deliveries per day | 9–15 | 0 |

Materials are in `docs/MERCHANT-DISCOVERY.md`. No outreach was sent, and none was automated.

## 22. Operating expense assumptions

There is one active versioned assumption set (`financial_assumption_versions`), and it propagates to every consumer (G47). The simulator default overhead is $1,200/month; the seeded fixed costs are $560/month. The mismatch is reconciled by explicit versions (L11). No real invoices are recorded (R43).

## 23. Working capital requirements

The month-1 cash need and runway are calculated from the active assumptions (`/app/economics`, SIMULATED). This needs real bank and invoice data (R44).

## 24. San Antonio simulation results

| Source | Result |
|---|---|
| Density benchmark (seed 42) | profit $3,819.93 → $5,515.70 |
| G49 operating day | passes on the real local database (10 synthetic orders, one return, balanced ledger) |

See `PILOT-READINESS.md` §Economics and `docs/SAN-ANTONIO-PILOT.md`.

## 25. Outstanding external decisions

**Founder:**
- record the readiness evidence;
- publish the privacy and retention policy (R24);
- restore hosted access (BLK-001);
- choose providers (BLK-003/004, DEP-010);
- approve an inference budget (DEP-009);
- staff a backup operator (DEP-008);
- arrange counsel, insurance and the entity (BLK-002).

**Merchants:** price acceptance and commitments.

## 26. Updated screenshots

`docs/screenshots/15…21` (2026-12-15):
- founder economics;
- system health;
- readiness gates;
- disabled workspace;
- route-guard refusal;
- courier and merchant at 360 px.

## 27. GitHub

| PR | Branch | Head / state |
|---|---|---|
| https://github.com/olu3242/RelayGrid/pull/1 | `claude/compassionate-planck-v9ou2b` | — |
| https://github.com/olu3242/RelayGrid/pull/2 | `claude/relaygrid-b04-b20` | head `76da1e2` |
| https://github.com/olu3242/RelayGrid/pull/3 | `claude/relaygrid-b21-b35` | drafts, unmerged |

Commits on PR #3, in order:
`215d151`, `7304749`, `5c25338`, `aedeea1`, `d45da28`, `2a81c84`, `861bd8e`, `646193e`, `aaa273f`, `b256657`, `29437d9`, `cfaa869`, `206df4b`, `9c32de8` (report), `f3483ae`, `e1a7805`, `e338ced`, `e3e220e` (WebKit diagnosis and fix), plus this report update.

## 28. CI results

| Commits | Result |
|---|---|
| 215d151 … 2a81c84 | both jobs green |
| 861bd8e … e338ced | database job green; app job green through Chromium E2E and the Firefox suite. The WebKit persona step failed on the single Founder overflow case |
| **e3e220e** | **both jobs green**: DB 532 assertions; unit 143; integration 61; Chromium 20; Firefox + WebKit 20 (10 + 10) |

The CI also runs:
- the upgrade path;
- the backup drill;
- an upload of the persona evidence artifact.

## 29. Deployment status

**Not deployed anywhere.** No hosted database changes, no production migrations and no hosted environment (NO-GO, BLK-001).

## 30. Independent GO / NO-GO decisions

| Decision | State | Reason |
|---|---|---|
| Local development | **NO-GO (recorded)**; eligible once a verifier records CI evidence for R01/R04/R05/R08 | gate needs a human decision |
| Integrated demo | NO-GO; eligible after the local GO plus R30/R32/R34/R35/R48 recorded | same |
| Merchant discovery | NO-GO | R24 policy; founder authorizes each conversation |
| Pricing validation | NO-GO | R16, R36 |
| Hosted staging | NO-GO | BLK-001 |
| UAT | NO-GO | staging, providers, testers |
| Controlled pilot | NO-GO | BLK-002/003/004, staffing, commitments, R50 |
| Full San Antonio operations | NO-GO | real-route evidence |
| Geographic expansion | NO-GO | prerequisite gates |
| Territory commercialization | NO-GO, refused by code | D-003, D-027 |

## 31. Exact remaining work and next executable action

**Engineering:** no executable engineering item remains without an external dependency. PR #3 is green and awaits review. Merging needs separate authorization.

**Then, all founder/external:**
1. Record CI evidence and decide the first two gates in `/app/readiness`.
2. Publish R24.
3. Run founder-led discovery.
4. Restore BLK-001 and run G01–G50 on staging.
5. Run the provider sandboxes.
6. Run human UAT.

---

## Addendum: B36–B40 (in-repo hardening after B35)

The goal was 20 batches; B21–B35 is 15. The registers left no further in-repo gaps in the B21 gap areas, so the five extra batches close the remaining limitations that need no external dependency.

| Batch | What | Status | Commit |
|---|---|---|---|
| B36 | Evidence retention sweep (L15): database-first purge, one object per transaction, one real sweep per day, off by default, switch gated on R24 PASS and audited | VERIFIED_CI (SQL 20, INT 6) | 28086cf |
| B37 | Race safety under parallel connections (L14, local scope); fixed the provider-event replay race | VERIFIED_CI (INT 7) | 57333ab |
| B38 | Route-guard coverage (L18): every page and handler classified; every handler self-checked | VERIFIED_CI (UNIT 7, mutation-checked) | bd107fc |
| B39 | Request correlation into the database, the worker and the logs | VERIFIED_CI (SQL 8, INT 5) | 275570f |
| B40 | Records (D-032..D-035, registers, evidence) and this addendum | — | this commit |

**Defects found by the new suites:**
- **Evidence purge order (B36).** Bytes were deleted before the legal-hold re-check. Fixed.
- **Provider-event replay race (B37).** Concurrent duplicate callbacks returned 422 for an event already applied. Money was never double-posted. Fixed with lock-before-replay-check.

**Counts after B36–B40 (local, 275570f):**

| Suite | Result |
|---|---|
| SQL | 560 assertions, 0 failing |
| Unit | 150 / 150 |
| Integration | 79 / 79 |
| E2E Chromium | 20 / 20 |
| Upgrade path | ok (11 new migrations) |

**CI on 275570f: both jobs green.** DB 560; unit 150; integration 79; Chromium 20; Firefox + WebKit 20; upgrade path ok. B36–B39 are VERIFIED_CI.

**Unchanged by B36–B40:**
- every hosted, provider, commercial and human item;
- BLK-001 (hosted Supabase access);
- all 10 gates recorded NO-GO;
- the purge switch stays off until R24 is published;
- local latency figures are not a load test (staging load test NOT_TESTED).

## Addendum: B41–B55 (second hardening program)

These 15 batches harden the security, privacy, reliability, data, CI and accessibility layers. None needs an external dependency.

| Batch | What | Status | Commit |
|---|---|---|---|
| B41 | Database rate limits on auth and public entry points (salted subject hashes; sign-in/recovery fail closed) | VERIFIED_CI | 2029075 |
| B42 | Per-request nonce CSP, HSTS, COOP | VERIFIED_CI | 23684bc |
| B43/B44 | Self-service data export; reviewed, blocker-checked, pseudonymizing erasure | VERIFIED_CI | e1ae52f |
| B45 | `/app/privacy`: export download, erasure request, owner/admin queue | VERIFIED_CI | b5b0e6f |
| B46 | Retention panel on `/app/health` | VERIFIED_CI | 9778a5b |
| B47 | `/app/audit`, with correlation-id search | VERIFIED_CI | fe23e2c |
| B48 | Skip link, `aria-current`, focus on form outcomes; **soft-navigation guard defect fixed** | VERIFIED_CI | 05cb5be |
| B49 | Outbox lease and reclaim; SIGTERM drain | VERIFIED_CI | cbc7686 |
| B50 | Batch-limited pruning of operational tables | VERIFIED_CI | 85be9a5 |
| B51 | 45 missing FK indexes, plus a lint | VERIFIED_CI | 3bb998a |
| B52 | CI supply-chain job | VERIFIED_CI (job green on 64ecbce) | 4207bff |
| B53 | Three-wave synthetic rehearsal; vacuous G49 assertion fixed | VERIFIED_CI (SIMULATED) | 222b1fc |
| B54 | Persona/axe sweep extended to 13 pages | VERIFIED_CI (Chromium, Firefox, WebKit) | 64ecbce |
| B55 | Records: D-036..D-042, L19..L22, registers, this addendum | — | this commit |

**CI:** run 49550302246 on 64ecbce: all three jobs green. DB 642, unit 154, integration 90, E2E Chromium 28, Firefox + WebKit 28 (persona sweep incl. the new pages), upgrade path ok, supply chain ok (0 vulnerabilities)

**Unchanged by B41–B55:**
- every hosted, provider, commercial and human item;
- BLK-001;
- all 10 gates recorded NO-GO;
- erasure legal review (L20);
- edge rate limiting (L19);
- action SHA pinning (L22).

E2E completion on a hosted environment, human UAT and the GO gates still need external access and people. They cannot be reached from this repository.

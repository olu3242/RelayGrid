# Blockers

| ID | Blocker | Impact | Owner | Unblock |
|---|---|---|---|---|
| BLK-001 | Supabase MCP returns "permission denied" for project `npyzastyanbwxptoutek` (still true on 2026-12-15; B59 read-only `list_tables` retry: "You do not have permission to perform this action") | Cannot inspect or reconcile hosted schema. The hosted auth adapter is built but cannot run against a project; hosted apply and staging are NO-GO (R02, R06, R25, R31, R33) | Founder | Restore access for this session/connector, then run `scripts/hosted/verify-readonly.ts` with a read-only role (prepared in B59; see HOSTED-VERIFICATION.md) |
| BLK-002 | No independent security/legal/insurance certification | Production, live dispatch, payments, payouts NO-GO (R19, R21, R23) | Founder | External review |
| BLK-003 | No payment processor / payout provider contracted (paid commitments are NO-GO) | Real money movement impossible (R14, R15) | Founder | Choose providers; test-mode keys via environment secrets, never in the repo |
| BLK-004 | No background-check provider | Hosted courier eligibility impossible; synthetic verification refused outside local (R17) | Founder | Contract provider; adapter writes `verification_source='provider'` |
| BLK-005 | ~~Merchant return billing undecided (D-020)~~ **Resolved in engineering (2026-12-15):** responsibility-based billing, D-023, `return-billing-v1` | Merchant terms still need counsel (BLK-002, R21) | Founder | Counsel review of merchant agreement terms |
| BLK-006 | Pricing v2 unvalidated with real merchants (R16) | Pilot economics are simulation-derived only | Founder | ≥3 merchant price conversations (founder-led; no automated outreach) |

**New external dependencies identified in B21–B35 (not blockers of local work):**

| ID | Dependency | Holds |
|---|---|---|
| DEP-007 | Human UAT testers with phones and assistive technology | UAT gate, L9 manual |
| DEP-008 | Backup operator (staffing) | R10, controlled pilot, RUNBOOKS §6.11 |
| DEP-009 | Approved inference budget | R29, live agent mode |
| DEP-010 | Routing provider choice and hosting (OSRM is self-hostable at no cost) | R31 |

# Blockers

| ID | Blocker | Impact | Owner | Unblock |
|---|---|---|---|---|
| BLK-001 | Supabase MCP returns "permission denied" for project `npyzastyanbwxptoutek` | Cannot inspect or reconcile hosted schema; hosted apply, hosted auth adapter, staging NO-GO (R02, R06, R25) | Founder | Restore access for this session/connector, then diff remote schema vs `supabase/migrations` |
| BLK-002 | No independent security/legal/insurance certification | Production, live dispatch, payments, payouts NO-GO (R19, R21, R23) | Founder | External review |
| BLK-003 | No payment processor / payout provider contracted (paid commitments are NO-GO) | Real money movement impossible (R14, R15) | Founder | Choose providers; test-mode keys via environment secrets, never in the repo |
| BLK-004 | No background-check provider | Hosted courier eligibility impossible; synthetic verification refused outside local (R17) | Founder | Contract provider; adapter writes `verification_source='provider'` |
| BLK-005 | Merchant return billing undecided (D-020) | Returns pay the courier but bill the merchant nothing | Founder | Decide policy; encode as a versioned pricing parameter |
| BLK-006 | Pricing v2 unvalidated with real merchants (R16) | Pilot economics are simulation-derived only | Founder | ≥3 merchant price conversations (founder-led; no automated outreach) |

# Resume point

**Branches:**
- B02: `claude/compassionate-planck-v9ou2b`, PR olu3242/RelayGrid#1 (draft).
- B04–B20: `claude/relaygrid-b04-b20`, PR olu3242/RelayGrid#2 (draft), based on the PR #1 branch.
- B21–B35: `claude/relaygrid-b21-b35`, PR olu3242/RelayGrid#3 (draft), stacked on PR #2.

**B21–B35 checkpoint (2026-12-15):**

| Wave | Batches | State |
|---|---|---|
| A | B27 recovery, B29 return billing, B24 revalidation | committed |
| B | B32 founder economics, B24 density simulation | committed |
| C | B23 routing quality, B26 evidence storage, B28 payments/payouts/screening, B31 notifications, B30 governed inference | committed |
| D1 | B25 offline PWA: manifest, service worker, IndexedDB queue, sync receipts, real-browser offline E2E (G27/G28), sign-out cleanup | committed |
| D2 | B22 Supabase Auth adapter, B33 reliability, B34 persona E2E/a11y, B35 readiness, docs | next |

Local suite counts at this checkpoint:
- DB: 466 assertions
- unit: 125
- integration: 47
- E2E: 6 (Chromium)

**Completed (local/CI scope):** B01, B02, B03 (tokens + prelaunch landing with live coverage and interest capture), and B04–B20.

**Records:**
- `IMPLEMENTATION-REGISTER.md`
- `GOLDEN-SCENARIOS.md`
- `PILOT-READINESS.md`
- `TEST-EVIDENCE.md`

## Commands
```bash
npm ci
scripts/db-test.sh                                   # SQL suites (needs PostgreSQL 16 server binaries)
npx vitest run                                       # unit
npm run test:integration                             # golden integration (ephemeral seeded DB)
npm run build && npm run test:e2e                    # Playwright pilot day
scripts/with-db.sh npx next start -p 3000            # demo: http://localhost:3000, sign in with a synthetic email from /signin
```

## Next executable tasks
1. **Founder decisions:**
   - D-020 return billing;
   - D-015 agent names;
   - confirm v2 pricing through merchant conversations (R16).
2. **When BLK-001 clears:**
   - diff the hosted schema against `supabase/migrations`;
   - build the Supabase Auth adapter (replacing the local session adapter);
   - apply migrations to a staging branch;
   - run G01–G20 against staging (R09).
3. **Evidence storage:** move from local disk to a private bucket.
4. **Accessibility, mobile and performance audits.** R-items for these are NOT_TESTED.

## Restrictions in force
- No hosted DB changes, no deploy, no merge.
- No live dispatch, payments, payouts or external communications.
- No paid commitments and no territory sales.

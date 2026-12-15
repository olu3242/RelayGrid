# Evidence retention (B26)

| Evidence | Storage | Access | Integrity | Retention |
|---|---|---|---|---|
| Delivery / failed-attempt / return photos | private object store (`evidence_objects`); local FS in development | signed links (default TTL 300 s) issued only after `authorize_evidence_access`; every upload, view, link, hold and purge is in `evidence_access_log` | SHA-256 recorded on the custody event and verified after upload | `evidence_retention_days` setting (365 by default) → `retention_until`; purge only via `evidence_retention_candidates`: past retention, no legal hold, order closed out, no open exception or dispute. The worker asks the database first: per object, one transaction runs `mark_evidence_purged` (re-checks and locks), deletes the bytes, then commits. A failed delete rolls back and is retried the next day (B36) |
| Custody events | `custody_events` (append-only) | RLS by order scope | immutable | life of the account plus 7 years (financial records) |
| Ledger | `journal_entries` / `journal_lines` (append-only, reversal by entry) | finance; merchant lines (statements); courier lines (earnings) | trial balance = 0 | 7 years |
| Audit / identity / readiness decisions | `audit_events`, `identity_events`, `readiness_gate_decisions` (append-only) | platform staff | immutable | 7 years |
| Tracking links | hashed tokens, at most 14 days, revocable | anonymous by token; no PII | — | expire automatically |

**Holds and restores:**
- **Legal hold.** `set_evidence_legal_hold` (owner/admin, privileged, reason ≥ 10 chars, audited) blocks purge.

**Upload and restore behaviour:**
- **Resumable uploads.** Uploads resume after interruption (G29).
- **Restore check.** The backup drill checks that every evidence reference exists in the restored storage. It reports missing objects rather than passing (G48).
- **Open items.** The 365-day evidence period is implemented as a setting. The record-retention periods in the table (7 years) are proposals. All of them become policy only when published (R24) and a scheduled purge job runs on staging; no scheduled purge is deployed.

## Retention sweep (B36)
- **Switch.** `evidence_retention_sweep_enabled` is **off by default**. Only `set_evidence_retention_sweep(enabled, reason)` changes it: platform owner/admin, privileged session, a reason of at least 20 characters, audited. Enabling is refused until R24 (the published retention policy) is recorded as PASS.
- **Schedule.** The worker attempts a sweep with each alert evaluation. `claim_evidence_retention_run` grants at most one real sweep per UTC day across all workers. Dry runs (`dryRun: true`) list candidates and delete nothing.
- **Order of operations.** For each candidate, in its own transaction:
  1. `mark_evidence_purged` re-checks retention, legal hold and open cases, and locks the row;
  2. the bytes are deleted;
  3. the transaction commits.

  Outcomes:
  - Held evidence is never deleted: a hold makes the row ineligible before any byte is touched, and `legal_hold and purged` is a table constraint.
  - A failed delete leaves the record active.
  - The residual case (bytes deleted, commit lost) appears in `reconcileEvidence` as missing bytes and raises `evidence_missing`.
- **History.** `evidence_retention_runs` holds every run: candidates, purged, failures. Completed runs are append-only. A run with failures emits `evidence.purge_failed`.
- **Verification.** SQL `99_b36_retention`; integration `wave-e-retention` (legal hold, failed delete, dry run, once-per-day, access log). Deployed scheduling is NOT_TESTED (needs a hosted worker, R11).

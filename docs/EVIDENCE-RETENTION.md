# Evidence retention (B26)

| Evidence | Storage | Access | Integrity | Retention |
|---|---|---|---|---|
| Delivery / failed-attempt / return photos | private object store (`evidence_objects`); local FS in development | signed links (default TTL 300 s) issued only after `authorize_evidence_access`; every upload, view, link, hold and purge is in `evidence_access_log` | SHA-256 recorded on the custody event and verified after upload | `evidence_retention_days` setting (365 by default) → `retention_until`; purge only via `evidence_retention_candidates`: past retention, no legal hold, order closed out, no open exception or dispute. Bytes are deleted first, then `mark_evidence_purged` (service only) |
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

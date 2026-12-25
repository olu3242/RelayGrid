# Recurring orders (B67)

Migration `20261223040000_b67_recurring_automation.sql`; tests `tests/db/99_b67_recurring.sql` (30 assertions, AUTOMATED_LOCAL).

| Concern | Behaviour |
|---|---|
| Timer | Worker `tick()` calls `generate_due_recurring_orders()` (service role only) after `expire_offers()`. It covers today+1 … today+`recurring_lead_days` (setting, default 1) in **each schedule's own time zone**. |
| Time zone / DST | Window times are local (America/Chicago default). Verified across 2027-03-14 and 2027-11-07: 09:00 local → 15:00 UTC (CST) / 14:00 UTC (CDT). |
| Duplicate prevention | `recurring_generation_log` PK (schedule_id, on_date). Re-running a date or the tick creates nothing; `generate_recurring_orders` counts only created orders. |
| Effective / end dates | `starts_on` / `ends_on` respected; non-scheduled weekdays skipped. |
| Pause | `pause_recurring_schedule(id, from, until, reason)`; dates in the window log `skipped_paused`; audited `recurring.paused` / `recurring.resumed`. |
| Contract pause (B82) | `pause_merchant_contract(org, from, until?, reason)` pauses every schedule of the merchant; dates log `skipped_contract_paused` with the reason. `end_merchant_contract_pause(id)`. Merchant owner/admin or platform owner/admin; audited `merchant_contract.paused` / `merchant_contract.resumed`. Checked after the schedule pause, before overrides. |
| Holidays | `set_recurring_override(org, schedule?, date, reason)` — schedule null = whole organization; logs `skipped_override`. `clear_recurring_override(id)`. |
| Contract versioning | `version` bumps when template, days, window, tz, starts_on or ends_on change; each generated date records the version used, so later dates use the new template and earlier ones keep theirs. |
| Cancellation | Generated orders cancel like any order; the log keeps `created` so the date is not regenerated. |
| Failure | Order creation runs inside an exception block: logs `failed` with the error, emits `recurring.generation_failed`, and WF03 waits at `generation_failed` (owner: operations). |
| RLS | Overrides and log readable by organization members and platform ops; writes only through the commands. |

## Pricing (B87)

The worker prices each generated draft (`claim_recurring_pricing` → address lookup and quote → `record_recurring_pricing`). The merchant is told in the app and presses **Confirm**; nothing is booked automatically. A failure is retried after 5 and then 15 minutes; after the third the merchant is asked to correct the order. Quotes last 30 minutes: confirming later prices the order again, and a changed price needs a second Confirm.

Not covered: hosted scheduler cadence (the worker is not deployed — BLK-001), and holiday calendars are entered manually (no external calendar feed).

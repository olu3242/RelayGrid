# San Antonio staging pilot

B02, B04–B12 partial. Database commit 85be4d8, migration 002 (relaygrid_pilot_workflow) applied to npyzastyanbwxptoutek. Isolated pilot_events is the synthetic job stream. It never writes delivery_orders. Pilot zones SAT-1 through SAT-9 are fixtures. The v1 simulated split rounds down courier and operator shares and assigns remaining cents to platform.

Serve repository root locally with python -m http.server 8080 --bind 127.0.0.1 and open /pilot/. Use approved synthetic Auth accounts only. Requires a pilot territory operated by the organization, separate dispatcher, courier and finance memberships. Dispatchers choose from available courier IDs returned by pilot_available_couriers. The database rechecks eligibility at assignment. The browser holds the session in memory. Courier row-level security permits event reads only while the courier has an active assignment, including the history of previous attempts on that job. Other member roles retain organization-wide event visibility. Never enter customer data.

## Custody and capacity

Migration 003 (relaygrid_custody_recovery, hosted version 20261212063744) extends B04, B09–B11 and B13 on staging. Capacity is one active job per courier within an organization. Pickup failure or a completed return releases the reservation and sets the job to failed. Dispatch can retry or cancel after retry. A failed job cannot settle.

After pickup, a courier can record delivery or report an incident. A hold blocks delivery and settlement. Dispatch can resume delivery or authorize return. Authorization alone preserves custody. Only the assigned courier can record return evidence. Each evidence ID must be distinct within a job. These IDs are synthetic assertions without external verification.

## Verification on December 12, 2026

- tests/pilot.sql and tests/custody.sql passed before and after migration in separate rollback transactions with synthetic authenticated claims. The 15-event recovery case included unauthorized action denial, held capacity, resume, return authorization, reassignment and replay. A single 1,237-cent simulated debit balanced against 865, 222 and 150 cents. Final hosted counts were zero Auth users, events and settlements.
- Anonymous roster access and direct authenticated reads of relay_pilot.reservations were denied by database grants.
- node --test tests/workspace.test.mjs passed 13 mocked workspace cases. node --check pilot/app.js passed.
- python tests/browser.py blocked before launch by missing Playwright Chromium. No hosted sign-in or browser verification, concurrent transaction test, or frontend preview. No production certification.
- Next address paged job history (the current workspace pauses at 1,000 events), synthetic hosted sign-in, concurrent contention, advisory route constraints, policy configuration and agent evaluation.

## Staging rollback

To pause actions, revoke execute on public.pilot_step(uuid,uuid,int,text,jsonb) and public.pilot_available_couriers(uuid) from authenticated and withdraw the pilot UI. Retain the event and journal records and the restricted read policy. Restore grants only after verification. Do not downgrade the state machine while any job is on hold or awaiting return.

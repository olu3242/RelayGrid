# San Antonio staging pilot

B02, B04–B12 partial. Database commit 85be4d8, migration 002 (relaygrid_pilot_workflow) applied to npyzastyanbwxptoutek. Isolated pilot_events is the synthetic job stream. It never writes delivery_orders. Pilot zones SAT-1 through SAT-9 are fixtures. The v1 simulated split rounds down courier and operator shares and assigns remaining cents to platform.

Serve repository root locally with python -m http.server 8080 --bind 127.0.0.1 and open /pilot/. Use approved synthetic Auth accounts only. Requires a pilot territory operated by the organization, separate dispatcher, courier and finance memberships. Dispatchers choose from available courier IDs returned by pilot_available_couriers. The database rechecks eligibility at assignment. The browser holds the session in memory. Courier row-level security permits event reads only while the courier has an active assignment, including the history of previous attempts on that job. Other member roles retain organization-wide event visibility. Never enter customer data.

## Custody and capacity

Migration 003 (relaygrid_custody_recovery, hosted version 20261212063744) extends B04, B09–B11 and B13 on staging. Capacity is one active job per courier within an organization. Pickup failure or a completed return releases the reservation and sets the job to failed. Dispatch can retry or cancel after retry. A failed job cannot settle.

After pickup, a courier can record delivery or report an incident. A hold blocks delivery and settlement. Dispatch can resume delivery or authorize return. Authorization alone preserves custody. Only the assigned courier can record return evidence. Each evidence ID must be distinct within a job. These IDs are synthetic assertions without external verification.

## Order history

Migration 004 (relaygrid_order_page, hosted version 20261212073515) extends B04 and B13. The workspace fetches 20 orders at a time, newest creation first, with an optional current-status filter. The read-only pilot_order_page function uses caller privileges and a timestamp plus UUID cursor. A single database snapshot supplies the current revision, the latest 12 actions and the permitted journal data. Full event history remains in pilot_events. Switching organization, changing the filter or creating a job starts on page one. Each page is a fresh read. New arrivals appear on refresh of the first page, and orders changing status can enter or leave a filtered view.

## Verification on December 12, 2026

- tests/pilot.sql and tests/custody.sql passed before and after migration in separate rollback transactions with synthetic authenticated claims. The 15-event recovery case included unauthorized action denial, held capacity, resume, return authorization, reassignment and replay. A single 1,237-cent simulated debit balanced against 865, 222 and 150 cents. Final hosted counts were zero Auth users, events and settlements.
- Anonymous roster access and direct authenticated reads of relay_pilot.reservations were denied by database grants.
- node --test tests/workspace.test.mjs passed 16 mocked workspace cases. node --check pilot/app.js passed.
- tests/order_page.sql passed before and after deployment. It traversed 1,001 same-timestamp orders in 21 pages at size 50 with an intervening insertion and update. The oldest order went through a 16-event history before simulated settlement. Courier visibility, finance-only journal visibility against dispatcher, cross-tenant denial and invalid inputs were checked. Anonymous RPC access is disabled. Both earlier SQL suites passed after deployment. No fixtures persisted.
- python tests/browser.py requires Playwright and Chromium or a PILOT_BROWSER executable path. Local browser binary missing. Browser fixtures intercept network calls. No hosted sign-in, concurrent transaction test, or frontend preview. No production certification.
- Next address synthetic hosted sign-in, concurrent contention, advisory route constraints, policy configuration and agent evaluation.

## Staging rollback

For migration 004 alone, restore the previous workspace, then revoke authenticated execute on public.pilot_order_page(uuid,timestamptz,uuid,text,int). The supporting index is additive. The earlier UI pauses at 1,000 events.

To pause actions, revoke execute on public.pilot_step(uuid,uuid,int,text,jsonb) and public.pilot_available_couriers(uuid) from authenticated and withdraw the pilot UI. Retain the event and journal records and the restricted read policy. Restore grants only after verification. Do not downgrade the state machine while any job is on hold or awaiting return.

## B08 route simulation

Dispatch roles can compare a closed zone and a time limit before assignment. The simulator assumes nine synthetic zones in row order on a 3×3 grid, orthogonal travel, and five minutes per link. It minimizes link count with breadth-first search. No road data, model, GPS, assignment or external calls are involved. The scenario is advisory and local to the card. Capacity enforcement remains in pilot_step. Tests cover all 72 directed lanes, deadlines, closures and invalid inputs. Real travel times and hosted sign-in remain unverified.

## B12 symbolic advisory agents and hosted authentication

Dispatch searches a simulated transition graph with availability and open-grid route checks. Recovery retains human review. Finance checks v1 allocations independently. Advice is local, read-only and deterministic. No LLM, external inference or automatic action. Route panel overrides are separate what-if inputs.

On December 12, 2026, staging HTTP checks passed for dispatcher, courier, finance and a nonmember. All four password grants returned 200 with the expected identity, membership and roster results. Only dispatch saw the roster. Local-scope logout returned 204 for each. Cleanup confirmed zero users, sessions and organizations. These checks cover hosted APIs with preconfirmed synthetic fixtures. Browser tests use mocked responses. Hosted browser login, signup, MFA, recovery and concurrency remain uncertified.

For isolated staging only, run tests/hosted/setup.sql once, substitute the public key from app.js for every PUBLISHABLE_KEY in check.sql, run it and always execute cleanup.sql immediately afterward. Requires privileged SQL and the http extension available. The disposable schema temporarily holds synthetic credentials. Never use real credentials. Results must contain four distinct personas, 200, two true checks and 204 for each.

## Hosted delivery verification — December 12, 2026

Staging deployment dpl_3is5U1tD7vTDdPd31KyGEsLSgzvX of 6f5deec reported READY. The dedicated staging project requires Vercel authentication. The first deployment received the default production target inside this isolated project. No commercial connections exist.

Run tests/hosted/delivery.sql with the same public-key substitution after setup and always run cleanup. All 18 checks passed using hosted Auth and PostgREST, covering four logins, order creation through delivery, outsider denial, settlement and replay, the 1237-cent journal and four logouts. Zero users, events and journal entries remained. This verifies the API path separately from the mocked browser tests. Full hosted browser testing, MFA, recovery, concurrent requests, expanded personas and launch certification remain open.

## Five pilot workspaces — December 12

Migration 005 adds customer and merchant membership roles. Each sees only their own requests, including status history, and accepts their own quotes. Merchant repeat is available for one pilot territory. Dispatcher maps to Fleet, owner/admin to Headquarters. HQ sees organization totals, exceptions and simulated volume. Courier retains active custody access. Finance alone records settlement.

Four hosted SQL suites passed including tests/requests.sql. Hosted API delivery.sql passed 37/37 checks across two orders with seven synthetic identities including a nonmember. The HQ total was 2474 cents. All seven login, membership, roster and logout checks passed. Cleanup removed fixtures. Use the same disposable setup procedure above with seven identities. Browser CI uses intercepted API responses and cannot certify a real account in the protected deployment. For rollback withdraw the UI and disable pilot commands before reverting role constraints. Preserve requester ownership records.

Staging build 6f1279c uses index.html at root, pilot/index.html for login and design/tokens.css. No public enrollment or real operations.

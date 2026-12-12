# San Antonio staging pilot

B02, B04–B12 partial. Database commit 85be4d8, migration 002 (relaygrid_pilot_workflow) applied to npyzastyanbwxptoutek. Isolated pilot_events is the synthetic job stream. It never writes delivery_orders. Pilot zones SAT-1 through SAT-9 are fixtures. The v1 simulated split rounds down courier and operator shares and assigns remaining cents to platform.

Serve repository root locally with python -m http.server 8080 --bind 127.0.0.1 and open /pilot/. Use approved synthetic Auth accounts only. Requires a pilot territory operated by the organization, separate dispatcher, courier and finance memberships. Assignment currently takes the courier user UUID. Browser holds the session in memory. All members can read the organization's synthetic event history. Courier filtering in the UI is for convenience only. Never enter customer data.

## Evidence and gaps

- tests/pilot.sql passed inside a rollback transaction before and after deployment under authenticated role with synthetic claims. Includes recovery, capacity rejection, evidence, replay and tenant isolation. No real login or simultaneous transaction test.
- node --test tests/workspace.test.mjs passed four mock UI command tests on Node 24.
- python tests/browser.py requires Playwright with Chromium. Pending browser execution and hosted UI preview. No accounts provisioned.
- Next verify hosted access with synthetic fixtures, tighten courier visibility, add paged history, roster lookup, post-pickup incident recovery, route constraints, versioned policy configuration and advisory agent evaluation. No release certification.

Staging only. For rollback remove the pilot UI, revoke authenticated function execution and retain event and journal evidence. No production authorization.

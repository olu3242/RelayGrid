# Event subscriptions (B64)

B56 found that six of the eight governed agents had **no event that ever reached them**. Their routes existed only on paper: PULSE, RELAY, GUARDIAN, FINN, SAGE, and ATLAS outside planning. B64 added the missing emitters, handlers and trigger grants. Each subscription below is verified by driving the **upstream entry point** and draining the real worker. No handler is called directly (`tests/integration/wave-f-agent-subscriptions.test.ts`; DB checks in `tests/db/99_b64_agent_triggers.sql`).

| Agent | Subscribed topic(s) | Upstream entry point exercised | Run state verified |
|---|---|---|---|
| ATLAS | `order.status_changed` → `ready_for_pickup` | `transition_order` | proposed |
| PULSE | `capacity.shortage` | `dispatchRoute` with no eligible courier | proposed / escalated |
| RELAY | `offer.rejected`, `offer.expired` | `reject_offer`; `expire_offers` on the worker tick | proposed |
| GUARDIAN | `route.economics_rejected`, `route.economics_deferred` | `revalidate_route_economics` | proposed |
| CLARA | `exception.opened` | `open_exception` | proposed |
| FINN | `finance.reconciliation_difference` | `reconcile_settlement_batch` with an injected ledger fault (fixture) | proposed |
| SAGE | `operations.day_closed` | `close_operating_day` | proposed |
| NEXUS | `prospect.created` | `submit_merchant_interest` (anonymous) | proposed |

## Negative paths
- An agent that is disabled → its run is `killed`, and no proposal is recorded.
- A trigger that is not granted → the run is `denied`.
- A duplicate shortage within an hour → one event.

**Mode:** deterministic fallback only, with no inference calls and no spend (D-031). This is **SIMULATED_AGENT / DETERMINISTIC_AUTOMATION**, not live-model certification.

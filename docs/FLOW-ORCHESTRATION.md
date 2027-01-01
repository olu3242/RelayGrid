# Flow orchestration (B64–B65)

Flows are choreographed rather than centrally orchestrated:
1. a business RPC changes state and emits an outbox event;
2. the worker routes the topic to a handler;
3. the handler either runs deterministic follow-up work or runs a **governed agent**, which proposes and never executes forbidden actions;
4. the Workflow OS records each hop as a step of the owning workflow.

| Topic | Emitted by | Consumer | Effect | Workflow |
|---|---|---|---|---|
| `order.*` | order transitions | worker order handler; **ATLAS** on `ready_for_pickup` | notifications captured; route-plan proposal | WF02, WF12, WF15 |
| `exception.opened` | `open_exception` | **CLARA** | customer message draft (capture-only) | WF19 |
| `prospect.created` | `submit_merchant_interest` | **NEXUS** | follow-up draft | WF01 |
| `offer.rejected`, `offer.expired` | `reject_offer`, `expire_offers` (worker tick) | **RELAY** (`rankRoute`) | courier re-ranking proposal | WF08 |
| `capacity.shortage` | `dispatchRoute` → `report_capacity_shortage` (deduplicated per route per hour) | **PULSE** | demand/capacity forecast, escalated when confidence is low | WF08, WF21 |
| `route.economics_rejected` / `_deferred` | `revalidate_route_economics` | **GUARDIAN** | risk flag | WF06 |
| `finance.reconciliation_difference` | `reconcile_settlement_batch`, `close_operating_day` | **FINN** | reconciliation explanation | WF17, WF20 |
| `operations.day_closed` | `close_operating_day` | **SAGE** | founder briefing | WF20 |
| `feedback.negative` | tracking-link feedback | worker | one `late_delivery` exception per order | WF19 |

Agent triggers are granted in `agent_definitions.triggers` (migration `20261223000000`, audited `agent.subscriptions_granted`).
The runtime **denies** a run whose trigger is not granted, and a disabled agent's run is recorded as `killed`. Every agent
proposal is a recommendation. Execution remains a deterministic RPC by an authorized human; see [AGENT-GOVERNANCE.md](AGENT-GOVERNANCE.md).

## B103–B105: order, and acting on a suggestion
- Events of one record are handled in order, also across a retry. Handlers must still be idempotent.
- RELAY no longer suggests a courier who declined the route or is still deciding. An expired offer is not a refusal.
- Suggestions appear on `/app/ops`. A person presses *Plan now* or *Offer now*; `executeSuggestion` then runs the normal planning or dispatch service as that person. Nothing is dispatched without that press unless `capacity_dispatch_mode` is switched to `auto`.

# Agent registry

The names are founder-approved working names (D-015). Agents **propose**; deterministic RPCs execute after the policy check.

- **Default mode:** deterministic fallback. No inference calls and no spend (D-031).
- **Source of truth:** `public.agent_definitions`, `public.agent_event_routes` and `public.agent_instruction_versions`.

| Code | Name | Responsibility | Capabilities | Event route (B30) | Outcome measure | Confidence threshold | Max cost/run |
|---|---|---|---|---|---|---|---|
| ATLAS | Route planning | Propose route plans for ready orders | read.orders, propose.route_plan | ORDER_CREATED | share of ready orders planned within the planning cycle | 0.70 | 50¢ |
| PULSE | Demand and capacity | Forecast demand, flag capacity gaps | read.orders, read.couriers, propose.forecast | CAPACITY_SHORTAGE | forecast gap closed before the window opens | 0.60 | 50¢ |
| RELAY | Dispatch coordination | Rank eligible couriers | read.routes, read.couriers, propose.courier_ranking | DISPATCH_TIMEOUT | offers accepted after re-ranking / minutes to acceptance | 0.75 | 50¢ |
| GUARDIAN | Policy and risk | Review proposals against hard policy | read.orders, read.exceptions, read.metrics | POLICY_EXCEPTION | violations caught before execution | 0.90 | 20¢ |
| CLARA | Support | Draft communications (capture-only) | read.orders, read.exceptions, propose.message_draft | CUSTOMER_ISSUE | drafts accepted by a human without edits | 0.80 | 30¢ |
| FINN | Financial reconciliation | Check ledger invariants | read.ledger, propose.reconciliation | RECONCILIATION_DIFFERENCE | differences explained before the batch closes | 0.95 | 20¢ |
| SAGE | Business intelligence | KPI summaries for founder briefings | read.metrics, read.orders, read.ledger | DAILY_OPERATIONS_CLOSED | briefings reviewed by the founder | 0.60 | 30¢ |
| NEXUS | Merchant onboarding and retention | Propose follow-ups (drafts only) | read.prospects, propose.merchant_followup, propose.message_draft | MERCHANT_INTEREST_RECEIVED | follow-up drafts approved within 48 h | 0.70 | 30¢ |

**AI features:** SAGE answers in the assistant and writes the day's summary, CLARA reads orders from messages and drafts support replies, NEXUS drafts follow-ups, GUARDIAN checks photos, ATLAS and RELAY own suggestions to plan and to offer. See [AGENT-GOVERNANCE.md](AGENT-GOVERNANCE.md#the-agent-operating-system).

**Subscriptions (B64):** every agent above is reachable from a real upstream event; see [EVENT-SUBSCRIPTIONS.md](EVENT-SUBSCRIPTIONS.md). Before B64 only ATLAS (planning), CLARA and NEXUS were.

**Forbidden for every agent:** pricing-policy change, ledger transfer, payout, agent-policy change, live dispatch. A forbidden proposal can only be stored as `denied` (table constraint).

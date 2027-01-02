# Agent governance

| Control | Mechanism | Evidence |
|---|---|---|
| Kill switch | `set_agent_enabled(code, false)`; a killed agent runs nothing, even with queued events | INT G41, `golden.test.ts` killed agent |
| Forbidden actions | Constraint `agent_forbidden_actions_denied`; proposals outside granted capabilities are stored as denied | SQL 60; INT G40 |
| Instruction versions | `agent_instruction_versions` (human-approved baseline v1); each run records the instruction version used | INT G40 |
| Escalation and review | Below-threshold confidence escalates; `review_agent_run` records reviewer and decision; HQ shows pending escalations | SQL 60; E2E pilot |
| Budgets | `inference_budgets(period, budget_cents, spent_cents)`; a run that would exceed the budget falls back to deterministic logic with a recorded reason | UNIT inference-adapter; INT G42 |
| Model selection | Only `INFERENCE_MODEL` (env); tests use `test-model`; no model identifier in code | UNIT inference-adapter |
| Outcome measures | One measure per event route (AGENT-REGISTRY) | INT G42 |
| Self-modification | None: agents cannot change policies, capabilities or instructions | SQL 60 forbidden actions |
| Outcome feedback (B79, WF21) | `record_agent_outcome` (people only): recommendation, reason, confidence, decision, authorized action, actual result, measured improvement (metric, baseline, observed, direction), human feedback and rating, plus agent, policy and instruction version and mode. Append-only; WF21 `outcome_feedback` step | SQL 99_b79; INT wave-h-agent-improvement (ATLAS chain); E2E workspace-controls |
| Governed improvement (B79) | Observe (`agent_performance` per version and mode) → Evaluate (deterministic `agent-eval-v1` on each daily close, or "Evaluate now") → Recommend (`agent_improvement_proposals`) → Human review (owner/admin, MFA, not the proposer) → Versioned approval → Controlled activation (new instruction version; stale proposals refused). Only instructions can change. Governance findings (e.g. confidence that does not separate accepted from rejected) go to the policy owner and are never activated | SQL 99_b79; INT wave-h-agent-improvement (CLARA v1 → v2); UNIT agent-improvement-b79 |
| Deterministic vs model-assisted | Every run, outcome and performance row carries `mode`. No live model is connected, so all recorded runs are `simulated` or `deterministic_fallback`; nothing here is evidence of live AI | INT wave-h-agent-improvement asserts the mode |

**Enabling live inference requires all of the following:**
1. a recorded evaluation on the instruction version (R29);
2. an approved budget (the database refuses the AI switch without one, and each feature without a passed answer test for the configured model);
3. R48 PASS;
4. a gate decision.

Until then the readiness register shows R29 and R48 NOT_TESTED.

## Carrying out a suggestion (B105)
- Only `dispatch.recommend` and `route_plan.propose` can be carried out. `begin_agent_execution` refuses every other kind, so an agent still cannot touch money, prices, accounts or messages.
- It needs a named operations person (never the service itself), an agent that is switched on, and a suggestion that was not rejected or already dealt with. The acceptance, the action and the outcome commit together, or not at all.
- Each suggestion ends once: `succeeded`, or `superseded` when the situation had already changed. If nothing could be done, no outcome is written and it stays open.

## The agent operating system
Every AI feature goes through one gate, `callModel` in `src/server/services/ai.ts`, which calls `begin_ai_call` before and `finish_ai_call` after. The background agents use `governedBrain` with the same budget.

| Before a call, in this order | Limit |
|---|---|
| AI model switch and the feature's own switch | off by default; owner only to turn on, operations can turn off |
| The agent is not stopped | per agent |
| A passed answer test for this model | 9 of 10, and all five that protect people |
| Requests | 100 per person per hour, 200 per organization per day |
| Cost | the largest possible cost is set aside from the month's budget, at most $5 per request; the rest comes back. A request that times out is charged in full |

| Feature | Agent | Reads | Result | Who decides |
|---|---|---|---|---|
| Assistant | SAGE | figures the person's role may see; courier names are replaced before sending | an answer, or a suggestion to plan an area or offer a route | operations, on Agents |
| Orders from a message | CLARA | the text, PDF or photo the merchant gives | filled-in forms; phone numbers and ZIP codes that are not in a typed message are removed | the merchant creates each order |
| Drafts | CLARA, NEXUS, SAGE | the one request, prospect or day | text in a box | the person edits and sends |
| Photo check | GUARDIAN | the evidence photo | a flag for operations; never blocks a courier or changes a delivery | operations |
| Background agents | all eight | as above in this document | proposals | as above |

- **Kept:** who asked, feature, model, tokens, cost, outcome. Never the content. Conversations stay 30 days, read orders 7, both only for their owner, and both go when a person is erased. An uploaded file is never stored.
- **Cannot be suggested:** anything about prices, courier pay, payouts, accounts or sending a message. A table constraint lists the only four kinds.
- **If the model fails or refuses:** the person sees why, and the ordinary way still works. There is no second model to fall back to, so the cost stays within the price that was configured.
- **Proof:** `tests/db/99_agent_os.sql`, `tests/integration/wave-o-agent-os.test.ts`, `tests/e2e/y-agent-os.spec.ts`. They prove the controls, not how well a real model answers; the answer test on the live account does that. R29 and R48 stay NOT_TESTED.

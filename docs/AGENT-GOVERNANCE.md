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
2. an approved budget;
3. R48 PASS;
4. a gate decision.

Until then the readiness register shows R29 and R48 NOT_TESTED.

## Carrying out a suggestion (B105)
- Only `dispatch.recommend` and `route_plan.propose` can be carried out. `begin_agent_execution` refuses every other kind, so an agent still cannot touch money, prices, accounts or messages.
- It needs a named operations person (never the service itself), an agent that is switched on, and a suggestion that was not rejected or already dealt with. The acceptance, the action and the outcome commit together, or not at all.
- Each suggestion ends once: `succeeded`, or `superseded` when the situation had already changed. If nothing could be done, no outcome is written and it stays open.

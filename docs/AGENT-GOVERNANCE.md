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

**Enabling live inference requires all of the following:**
1. a recorded evaluation on the instruction version (R29);
2. an approved budget;
3. R48 PASS;
4. a gate decision.

Until then the readiness register shows R29 and R48 NOT_TESTED.

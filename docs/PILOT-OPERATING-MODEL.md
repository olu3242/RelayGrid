# Pilot operating model

**Deliberately lean.** The model has none of the following:
- company fleet;
- warehouse;
- office;
- premature hiring;
- microservices;
- mandatory paid cloud or AI.

| Role | Who | Responsibilities | Tooling |
|---|---|---|---|
| Founder / HQ | founder | pricing decisions, readiness and gate decisions, merchant conversations, escalations, can drive (operating model B) | `/app/hq`, `/app/economics`, `/app/readiness`, `/app/crm` |
| Operations | founder at first; backup operator required for R10 | plan, offer, exceptions, returns, courier contact | `/app/ops`, `/app/health` |
| Finance | founder with a bookkeeper | settle, reconcile, statements, journal export | `/app/finance` |
| Couriers | independent contractors (agreement needs counsel, R19) | accept offers freely, custody steps, offline-capable | `/app/courier` (PWA) |
| Fleet partners | partner organizations | manage their couriers | `/app/fleet` |
| Agents | 8 governed agents (proposal-only) | drafts, rankings, briefings, reconciliation checks | `/app/agents` |

**Daily rhythm:** see RUNBOOKS §4 (dispatcher, settlement, founder daily).

**Operating models:**
- **A, founder-only:** capacity-bound. It cannot reach the income target (G45).
- **B, mixed:** the founder drives part of the day.
- **C, non-driving:** the founder does not drive.

Each model's economics are SIMULATED (FOUNDER-ECONOMICS).

**Escalation:**
- SEV1 and SEV2 go to the founder immediately (RUNBOOKS §3).
- With no backup operator, a founder outage pauses onboarding (RUNBOOKS §6.11).

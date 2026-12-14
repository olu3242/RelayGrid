# B04–B20 master plan

**Branching:** stacked on PR #1 (B02 closure). Work happens on branch `claude/relaygrid-b04-b20`, with PR olu3242/RelayGrid#2 as a draft. No merge, deploy or hosted change without founder approval.

## Waves (executed in dependency order)
| Wave | Batches | Outcome | Commits |
|---|---|---|---|
| 0 | B02 closure, B03 prerequisites | Owner invariant (race-tested), immutable membership keys, scoped HQ access, coverage functions, CI | PR #1 |
| 1 | B04–B06 | Identity/workspaces/outbox; order engine; versioned pricing + quotes | 50c7689, 986dbe8 |
| 2 | B07–B09 | Capacity; routes; floor-checked dispatch with race safety | fcf425d |
| 3 | B10–B12 | Custody evidence; exceptions; immutable ledger + settlement | fcf425d |
| 4 | B13–B14 | Digital twin (found v1 pricing unviable → D-016 v2); grant hygiene; CI app job | f2036a0, abe36a7 |
| 5 | B15–B17 | Governed agents; CRM capture; tracking/feedback/notifications | 3651f8b, 970f2c9 |
| 6 | B18–B20 | Network intelligence; founder command center; readiness register | 3651f8b, 970f2c9 |
| 6b | Golden completion | G03/G04/G05/G10/G11/G18; failed-attempt and return evidence; reservation release | 4b2693d |

## Architecture (as built)
- **Database is the authority.** Every write goes through a security-definer RPC that re-checks role, tenant, state machine, evidence and economic floors.
  - Clients hold no table write grants. CI asserts this.
  - TS engines (pricing, routing, ranking, simulation, agents) propose. The DB disposes.
- **The server adapter mirrors PostgREST.** Each request runs in one transaction as `anon`, `authenticated` or `service_role`, with JWT claims set, so RLS applies to UI code exactly as to any client.
- **Async work uses a transactional outbox:** SKIP LOCKED, backoff, dead-letter. The worker drives notifications (capture-only) and agents (simulated).
- **Money:** integer cents, deterministic rounding, and a balanced, append-only, idempotent ledger. Payments and payouts are simulated.

## MVP vs future state
| Area | MVP (built) | Future (not built) |
|---|---|---|
| Auth | Local HMAC session adapter (local/CI only) | Supabase Auth adapter + MFA enrolment UI (BLK-001) |
| Routing | Haversine × detour, labelled approximate | Road-network provider with the fallback kept |
| Evidence storage | Local disk + SHA-256 in DB | Private object storage bucket with signed URLs |
| Payments/payouts | Simulated provider, signed-callback contract | Processor + payout provider in test mode (R14/R15) |
| Notifications | Captured in DB, never sent | Channel providers after consent/legal review |
| Agents | Deterministic simulated brains | Evaluated live-model brains behind the same runtime (R29) |
| Courier app | Responsive web workspace | Offline-first PWA using the existing idempotent client_event_id contract |

## Resume
See `RESUME.md`.

# RelayGrid gap closure register — 2026-12-12

Scope: staging/relay-flow and Supabase npyzastyanbwxptoutek. This is an evidence-based audit, not production certification.

## Verified current baseline
- Six public tables: organizations, organization_memberships, territories, delivery_orders, pilot_events, pilot_journal; RLS enabled on all six.
- Staging branch exists separately from main.
- Pilot docs report seven synthetic identities, five pilot workspaces, hosted API 37/37, mocked browser tests and independent PostgreSQL contention CI.
- Pilot order state lives in pilot_events; delivery_orders is not used by that workflow.
- Nine-zone BFS route simulator, synthetic evidence IDs, balanced simulated journal and symbolic advisory.
- Interactive landing partially implemented; full image-led carousel, approved assets and visual fidelity remain open.
- Hosted browser-to-service E2E, MFA, recovery, load, production readiness not certified.

## P0: implement next
| ID | Gap | Acceptance test |
|---|---|---|
| RG-P0-01 | Two branches and release evidence drift | CI references tested SHA; staging deployed SHA matches repository; no unreviewed production merge |
| RG-P0-02 | Identity lifecycle | Invite, accept, revoke, reset and MFA tests across distinct roles and tenants |
| RG-P0-03 | Split order model | Single canonical order ID, transactional state/event projection, retry/idempotency and rollback tests |
| RG-P0-04 | Privileged RPC security | Cross-tenant, role escalation, malformed payload, revoked-session and concurrency adversarial tests |
| RG-P0-05 | Hosted browser certification | Real protected staging browser signs in, completes synthetic order, courier custody, finance settlement and signs out |
| RG-P0-06 | Design fidelity | Screenshots at mobile/desktop; loaded fonts, image assets, keyboard/touch carousel, reduced-motion and zero overlap |

## P1: expand after P0
| ID | Gap | Acceptance test |
|---|---|---|
| RG-P1-01 | Routing service | OR-Tools or equivalent solver: capacity, windows, eligibility, route cost, infeasibility explanation and deterministic fixtures |
| RG-P1-02 | Dispatch capacity | Concurrent multi-courier assignments and replan under conflicts |
| RG-P1-03 | Delivery proof | Authenticated custody signatures, timestamped evidence and auditable integrity |
| RG-P1-04 | Settlement policy | Versioned allocations, rounding, ledger double entry, reversal and idempotency |
| RG-P1-05 | Agent runtime | Governed tool access, durable jobs, human approval, replay, evaluation and audit |
| RG-P1-06 | Territory operations | Operator onboarding, permissions, territory lifecycle and reporting |
| RG-P1-07 | Personas | Twelve themes with role-specific information architecture; avoid equating theme to authorization |

## P2: staging-to-production gates
- External payment and messaging adapters in sandbox only.
- Load, accessibility, resilience, security and operational monitoring certification.
- Independent review of local delivery, courier classification, territory agreements, tax and insurance.
- Live dispatch, payments, payouts, and territory sales remain disabled.

## Execution order
1. Reconcile repository and deployed staging SHA.
2. Repair privileged security and hosted E2E coverage.
3. Establish canonical order lifecycle and transaction boundaries.
4. Complete interactive landing and persona workspace UI.
5. Implement real solver and dispatch adapters.
6. Add governed agents and versioned finance.
7. Run full certification, document evidence and issue explicit GO/NO-GO.

No item is marked complete without linked test evidence.

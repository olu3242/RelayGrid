# Architecture

One deployable Next.js application, one PostgreSQL database (Supabase in hosted form), and one outbox worker process.
- No microservices.
- No mandatory paid cloud service.
- No mandatory paid inference.

## Layers
| Layer | What | Where |
|---|---|---|
| Data and rules | Tables with RLS on every table. Every write is a `security definer` RPC with `search_path=''` that re-checks role, tenant, state and money invariants. There are append-only histories (orders, custody, ledger, audit, identity, readiness decisions). | `supabase/migrations/` (canonical, D-007) |
| Domain engines | Pure TypeScript with no I/O: pricing, routing planner, dispatch ranking, simulation, founder economics, offline queue, recovery recommendations, network analytics | `src/domains/` |
| Adapters | Provider seams with fail-closed configuration: Supabase Auth, routing (approximate or OSRM), storage (local FS or Supabase Storage), payments/payouts/screening (simulated or sandbox), inference (deterministic fallback or `INFERENCE_MODEL`, every feature through the one gate in `services/ai.ts`) | `src/server/adapters/` |
| Services | Orchestrate adapters and RPCs: operations, identity, evidence, notifications, agents, courier sync, health, economics | `src/server/services/` |
| Interface | App Router persona workspaces under `/app/*`, plus `/auth/*`, `/track/[token]`, `/api/*` (health, ready, courier sync, evidence, payment webhooks) | `src/app/` |
| Edge | `src/proxy.ts` adds `x-correlation-id` and `x-rg-pathname`. The layout guard renders only routes in the persona's navigation (D-028). | `src/proxy.ts`, `src/app/app/layout.tsx` |
| Worker | Drains `app_private.outbox` with retries and dead letters; reports heartbeats; evaluates alerts every 15 ticks | `src/server/worker.ts` |
| Street map | Static SVG paths cut into tiles by `scripts/map/build.py` from Overture Maps (© OpenStreetMap contributors, ODbL: keep the credit on the map); drawn by the browser, places come from the reader's own row rules | `public/map`, `src/lib/map.ts`, `src/app/_ui/map.tsx`, `src/server/services/live-map.ts` |
| Offline client | Service worker plus IndexedDB queue; replays through `/api/courier/sync` into `apply_offline_transition` (receipts give exactly-once) | `public/sw.js`, `src/app/app/courier/offline-sync.tsx` |

## Request path
```
browser → proxy (correlation id) → server component / action / route handler
        → withUser({sub,aal}) | withService(actor) | withAnon   (src/server/db.ts sets request.jwt.claims; role switch)
        → RPC (guards, invariants, audit, outbox emit) → RLS-protected tables
outbox → worker (agents, notifications capture, alerts) → append-only results
```

## Trust boundaries
- The browser never receives the service-role credential. The local adapter uses database roles; the hosted adapter verifies the Supabase JWT server-side.
- The `service` path (no `auth.uid()`) is used only by the planner, dispatch, quotes and the worker. RPCs that need a human actor refuse it.
- Money is integer cents with deterministic rounding. The trial balance must sum to zero: a CI assertion and an alert rule.

## Event-driven evolution
Every state change emits an outbox event. The agent event matrix (`agent_event_routes`) maps eight event types to eight governed agents that propose, never execute (D-015, D-031). Future autonomy is added by:
1. granting a capability;
2. passing an evaluation (R48);
3. recording a gate decision.

It is never added by changing code paths silently.

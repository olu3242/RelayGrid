# Routing engine

## Planner (`src/domains/routing`, `planTerritory`)
The planner is a deterministic constraint planner. It enforces:
- capacity (12 parcels and 40 kg by default);
- delivery windows;
- pickup-before-drop-off precedence;
- at most 16 stops;
- a detour factor of at most 2;
- service minutes per stop;
- a maximum route duration (180 min).

The database recomputes miles on `create_route_plan`. Every plan stores a human-readable explanation.

## Quality classes (B23, D-024)
| Class | Meaning | Source |
|---|---|---|
| PROVIDER_VERIFIED | measured by a contracted routing provider | (none configured) |
| ROAD_NETWORK_LOCAL | self-hosted road network (OSRM) | `OSRM_URL` |
| APPROXIMATE | haversine × detour factor | default |
| SIMULATED | simulation only | simulator |
| UNAVAILABLE | provider failed and no fallback is allowed | recorded with a reason |

`record_route_quality` stores the class, source, uncertainty and fallback reason.
- **Fallback.** When the provider fails, the planner falls back to APPROXIMATE and records why (G24).
- **Pay protection.** Pay floors use the conservative basis, so a provider estimate never lowers courier pay.

## Economics gate (B24)
`revalidate_route_economics` runs on live revenue at the lowest floor-safe pay before any offer:
- **approved:** the route is offered.
- **deferred:** unprofitable with time left; the route is not offered.
- **rejected:** unprofitable with no time left; the route is not offered.

Evidence: G26.

## B60 — road-network verification status

| Item | Status | Evidence |
|---|---|---|
| OSRM adapter ↔ real engine (osrm-routed v5.26.0, MLD, official car.lua) | **AUTOMATED_LOCAL** on a **synthetic** grid at Null Island | `scripts/osrm/verify-local.sh` → `tests/unit/osrm-live.test.ts` → `docs/execution/evidence/osrm-local-contract.json` |
| Distances equal the graph's road distance (6.91 mi corner to corner vs 4.89 mi straight line; multi-stop 2.76 mi = sum of legs) | verified on the synthetic graph | same |
| **Defect fixed:** OSRM snaps any point to the nearest road and answers `Ok`; a point 149 km from the network returned 11.1 km labelled ROAD_NETWORK_LOCAL | adapter now returns UNAVAILABLE above `OSRM_MAX_SNAP_METERS` (default 250 m) and reports `maxSnapMeters`; the fallback then labels the figure APPROXIMATE | `tests/unit/routing-adapters.test.ts`, live test `off_network` |
| San Antonio road distances (Downtown, Medical Center, Airport, Stone Oak, Northwest, South SA, cross-city) | **BLOCKED_EXTERNAL** — no OSM extract reachable: `download.geofabrik.de` resets the TLS handshake through the session proxy even after being allow-listed; `router.project-osrm.org` / Overpass are not allowed (and the public demo server is not for production use) | `tests/unit/routing-adapters.test.ts` keeps APPROXIMATE figures for the seven pairs, labelled ±25% |
| Mileage breakdown (loaded / repositioning / return) | computed by the DB (`app_private.offer_economics`, B61) from APPROXIMATE road miles; return miles are a KPI only | `tests/db/99_b61_courier_economics.sql` |

No San Antonio figure in this repository is a road measurement. To produce one: `OSM=/path/texas-latest.osm.pbf WORK=/tmp/osrm scripts/osrm/verify-local.sh` builds the real extract (≈ 4 GB RAM), then set `OSRM_URL` for the app; the live test file must be extended with San Antonio pairs and tolerances only after those runs exist.

## B75 — routing-confidence hold

An offer is a pay promise made on a distance basis. When that basis cannot be trusted, the route is **held**: it stays `planned` and nothing is offered. A hold never lowers pay; `record_route_quality` only ever grows the basis.

| Condition | Rule (setting `routing_confidence`) | Result |
|---|---|---|
| No quality record | DB approximate basis, assumed ±25% (`approximate_default_uncertainty_pct`) | offerable (the pre-B75 basis) |
| `UNAVAILABLE` | — | held: "distance unavailable: the pay basis cannot be protected" |
| Uncertainty > `max_uncertainty_pct` (35) | the upper-bound basis `pay_basis_upper_miles` is disclosed | held |
| `computed_at` older than `max_age_minutes` (180) | `dispatchRoute` re-measures once with the configured adapter (OSRM_URL, else approximate: no new provider cost) | held only if still stale or uncertain after the refresh |
| `SIMULATED` while `dispatch_mode` = live | `hold_simulated_in_live_dispatch` | held |

- **Enforcement:** the BEFORE INSERT trigger `route_offers_routing_gate` covers every offer path: ops, the capacity engine and RELAY.
- **Reporting:** `report_routing_hold` audits and emits `route.routing_hold`, at most once per route per hour.
- **Display:** the ops Routes table shows quality, ±uncertainty, source and timestamp, plus a `held` badge with the reasons.
- **Capacity engine:** on a hold, the engine cancels its plan and returns the orders to the next replan.
- **Tests:**
  - `tests/db/99_b75_routing_confidence.sql` (23 assertions);
  - `tests/integration/wave-h-routing-confidence.test.ts`, covering the stale refresh → offer, and UNAVAILABLE → hold with a deduplicated report.

### San Antonio comparison harness

`scripts/osrm/compare-san-antonio.ts` compares the seven pairs: downtown→medical center, downtown→airport, airport→Stone Oak, medical center→northwest, downtown→south, south→Stone Oak and northwest→south.

- **Status rule:** `MEASURED_LOCAL` only when every pair is answered `ROAD_NETWORK_LOCAL`; otherwise `BLOCKED`, with reasons.
- **Without OSRM_URL:** writes `docs/execution/evidence/road-network-san-antonio.json` as BLOCKED (BLK-007).
- **Against the real osrm-routed v5.26.0 on the synthetic grid:** all seven pairs were refused (max snap 11,102,206 m against a 250 m limit; exit 1). Evidence: `road-network-sa-vs-synthetic-graph.json`. This shows the harness cannot turn a non-covering graph into San Antonio road evidence.

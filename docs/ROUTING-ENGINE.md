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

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

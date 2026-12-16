/**
 * B75 (L28): compare the APPROXIMATE estimate (haversine x detour) with a real road network for seven San Antonio
 * pairs. A road figure is recorded only when an OSRM engine serving a real extract answers with ROAD_NETWORK_LOCAL
 * (snap distance within OSRM_MAX_SNAP_METERS). Anything else is written as BLOCKED with the reason: a haversine
 * estimate is never labelled as a road measurement, and no provider is called that is not configured (no new cost).
 *
 * Usage: OSRM_URL=http://127.0.0.1:5000 npx tsx scripts/osrm/compare-san-antonio.ts
 *        (without OSRM_URL the run records BLOCKED evidence and exits 0; with OSRM_URL and a failed pair it exits 1)
 * Output: docs/execution/evidence/road-network-san-antonio.json
 */
import { writeFileSync } from "node:fs";
import { ApproximateRouting, OsrmRouting, type RouteEstimate } from "../../src/server/adapters/routing";
import { SA_ZONES } from "../../src/domains/simulation/density-experiment";

const PAIRS: [string, string][] = [["downtown", "medical_center"], ["downtown", "airport"], ["airport", "stone_oak"], ["medical_center", "northwest"],
  ["downtown", "south"], ["south", "stone_oak"], ["northwest", "south"]];
const OUT = process.env.OUT ?? "docs/execution/evidence/road-network-san-antonio.json";
const AT = new Date(Date.UTC(2027, 0, 5, 17, 0)); // Tue 11:00 CST off-peak, fixed so the approximate figures are reproducible
const DETOUR_BPS = 13000;
const BAND = 25; // the APPROXIMATE class discloses ±25%

// Environment blockers observed when this harness was written (re-run where they no longer hold).
const KNOWN_BLOCKERS = [
  { id: "BLK-ROAD-1", what: "OSM extract download", detail: "download.geofabrik.de is on the allowlist but the connection is reset/closed mid-exchange through the session proxy (curl: Recv failure: Connection reset by peer; ws_closed_mid_exchange), observed 2026-12-16 for texas-latest.osm.pbf, its .md5 and texas-updates/state.txt" },
  { id: "BLK-ROAD-2", what: "containerised OSRM", detail: "docker client present, daemon absent (/var/run/docker.sock missing); the prebuilt osrm-backend v5.26.0 binaries from scripts/osrm/verify-local.sh still work, but need an extract" },
  { id: "BLK-ROAD-3", what: "other sources", detail: "router.project-osrm.org and the Overpass API are not on the allowlist (and the public demo server is not for production use); none were used" },
];

async function main() {
  const approx = new ApproximateRouting(DETOUR_BPS);
  const url = process.env.OSRM_URL;
  const road = url ? new OsrmRouting(url, { timeoutMs: Number(process.env.OSRM_TIMEOUT_MS ?? 5000), maxSnapMeters: Number(process.env.OSRM_MAX_SNAP_METERS ?? 250) }) : null;
  const rows = [];
  for (const [a, b] of PAIRS) {
    const pts = [SA_ZONES[a]!, SA_ZONES[b]!];
    const ap = await approx.route(pts, AT);
    const rd: RouteEstimate | null = road ? await road.route(pts, AT) : null;
    const measured = rd?.distanceQuality === "ROAD_NETWORK_LOCAL" && rd.distanceMiles !== null;
    const delta = measured ? Math.round(((ap.distanceMiles! - rd!.distanceMiles!) / rd!.distanceMiles!) * 1000) / 10 : null;
    rows.push({
      pair: `${a} -> ${b}`,
      approximate: { miles: ap.distanceMiles, minutes: ap.durationMinutes, quality: ap.distanceQuality, uncertainty_pct: ap.uncertaintyPct, label: "haversine x 1.30 detour — NOT a road measurement" },
      road: rd ? { miles: measured ? rd.distanceMiles : null, minutes: measured ? rd.durationMinutes : null, quality: rd.distanceQuality, status: rd.providerStatus,
        max_snap_m: rd.maxSnapMeters ?? null, reason: measured ? null : rd.fallbackReason ?? "not measured" } : null,
      approx_minus_road_pct: delta,
      within_disclosed_band: delta === null ? null : Math.abs(delta) <= BAND,
    });
  }
  const measuredAll = rows.every((r) => r.road?.quality === "ROAD_NETWORK_LOCAL");
  const status = !url ? "BLOCKED" : measuredAll ? "MEASURED_LOCAL" : "BLOCKED";
  const evidence = {
    generated_by: "scripts/osrm/compare-san-antonio.ts",
    status,
    status_rule: "MEASURED_LOCAL only when every pair is answered by an OSRM engine on a real extract (ROAD_NETWORK_LOCAL); otherwise BLOCKED",
    osrm_url_configured: Boolean(url),
    blockers: status === "BLOCKED" ? (url ? [{ id: "BLK-ROAD-4", what: "OSRM graph coverage", detail: "OSRM_URL answered but not every San Antonio pair snapped to its graph (see rows)" }] : KNOWN_BLOCKERS) : [],
    approximate_band_pct: BAND,
    computed_for: AT.toISOString(),
    rows,
    consequence: status === "MEASURED_LOCAL"
      ? "Road distances measured locally; compare the deltas with the ±25% band before tightening routing_confidence.max_uncertainty_pct"
      : "Every San Antonio distance stays APPROXIMATE (±25%). Offers on routes above routing_confidence.max_uncertainty_pct, stale or UNAVAILABLE are held (B75)",
  };
  writeFileSync(OUT, JSON.stringify(evidence, null, 2) + "\n");
  console.log(`${status}: ${rows.length} pairs -> ${OUT}`);
  if (url && !measuredAll) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

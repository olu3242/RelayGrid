#!/usr/bin/env bash
# B60: run the routing adapter against the REAL OSRM engine on a SYNTHETIC grid (no map extract needed).
# Downloads the official v5.26.0 prebuilt binaries (GitHub release) and car.lua profile (raw.githubusercontent.com)
# into $WORK, builds the grid, starts osrm-routed on a free local port, runs tests/unit/osrm-live.test.ts, stops it.
# With a real extract (e.g. Geofabrik texas-latest.osm.pbf) pass OSM=path to build it instead; tests then need real points.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="${WORK:-$(mktemp -d)}"; V=v5.26.0; PORT="${PORT:-5055}"
mkdir -p "$WORK/bin" "$WORK/profiles/lib" "$WORK/data"
if [ ! -x "$WORK/bin/binding/osrm-routed" ]; then
  curl -fsSL -o "$WORK/bin/osrm.tgz" "https://github.com/Project-OSRM/osrm-backend/releases/download/$V/node_osrm-$V-node-v93-linux-x64-Release.tar.gz"
  tar -xzf "$WORK/bin/osrm.tgz" -C "$WORK/bin"
fi
for f in car.lua lib/access.lua lib/destination.lua lib/guidance.lua lib/maxspeed.lua lib/measure.lua lib/profile_debugger.lua \
         lib/relations.lua lib/sequence.lua lib/set.lua lib/tags.lua lib/utils.lua lib/way_handlers.lua lib/pprint.lua; do
  [ -f "$WORK/profiles/$f" ] || curl -fsSL -o "$WORK/profiles/$f" "https://raw.githubusercontent.com/Project-OSRM/osrm-backend/$V/profiles/$f"
done
B="$WORK/bin/binding"; export LD_LIBRARY_PATH="$B"
SRC="${OSM:-$WORK/data/grid.osm}"
[ -n "${OSM:-}" ] || python3 -I "$ROOT/scripts/osrm/synthetic-grid.py" "$SRC"
BASE="$WORK/data/$(basename "${SRC%%.*}").osrm"
"$B/osrm-extract" -p "$WORK/profiles/car.lua" "$SRC" >/dev/null
"$B/osrm-partition" "$BASE" >/dev/null && "$B/osrm-customize" "$BASE" >/dev/null
"$B/osrm-routed" --algorithm mld -p "$PORT" "$BASE" >"$WORK/routed.log" 2>&1 & PID=$!
trap 'kill $PID 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do curl -s --noproxy '*' "http://127.0.0.1:$PORT/route/v1/driving/0,0;0.01,0" >/dev/null && break; sleep 0.2; done
cd "$ROOT" && NO_PROXY='*' no_proxy='*' OSRM_LIVE_URL="http://127.0.0.1:$PORT" npx vitest run tests/unit/osrm-live.test.ts

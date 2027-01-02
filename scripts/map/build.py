"""Builds the street map under public/map from open data, so the app needs no map company and no address leaves it.

  python3 -m venv v && v/bin/pip install pyarrow shapely && v/bin/python scripts/map/build.py <work folder> [release]

Source: Overture Maps (roads, water, parks: (c) OpenStreetMap contributors, ODbL; places: Overture Maps Foundation), read from its public S3 bucket.
The work folder keeps the download; delete it to fetch again. Run it again a few times a year: streets change slowly.
Units: 40,000 to a degree of latitude (about 2.8 m), x scaled by cos(29.5). The same numbers are in src/lib/map.ts.
"""
import json, math, os, sys
from collections import defaultdict
from urllib.parse import urlparse
import pyarrow.compute as pc, pyarrow.dataset as ds, pyarrow.fs as fs, pyarrow.parquet as pq
from shapely import from_wkb, transform
from shapely.geometry import box
from shapely.ops import linemerge

WEST, SOUTH, EAST, NORTH, K, TILE = -98.85, 29.17, -98.17, 29.80, 40000, 1600
KX = K * math.cos(math.radians(29.5))
work, release = sys.argv[1], (sys.argv[2:] or ["2026-12-16.0"])[0]
out = os.path.join(os.path.dirname(__file__), "../../public/map"); os.makedirs(out + "/t", exist_ok=True)

def get(name, kind, cols):
    path = os.path.join(work, name + ".parquet")
    if not os.path.exists(path):
        opt = dict(anonymous=True, region="us-west-2")
        if os.environ.get("HTTPS_PROXY"):
            p = urlparse(os.environ["HTTPS_PROXY"]); opt["proxy_options"] = dict(scheme=p.scheme, host=p.hostname, port=p.port, **({"username": p.username, "password": p.password} if p.username else {}))
        if os.environ.get("SSL_CERT_FILE"): opt["tls_ca_file_path"] = os.environ["SSL_CERT_FILE"]
        b = lambda k: pc.field("bbox", k)
        t = ds.dataset(f"overturemaps-us-west-2/release/{release}/{kind}", filesystem=fs.S3FileSystem(**opt), format="parquet")
        pq.write_table(t.to_table(columns=cols, filter=(b("xmin") < EAST) & (b("xmax") > WEST) & (b("ymin") < NORTH) & (b("ymax") > SOUTH)), path)
    return pq.read_table(path).to_pylist()

project = lambda g: transform(from_wkb(g), lambda c: (c * [1, -1] + [-WEST, NORTH]) * [KX, K])
AREA = box(0, 0, (EAST - WEST) * KX, (NORTH - SOUTH) * K)
name = lambda r: (r["names"] or {}).get("primary")
lines = lambda g: [x for x in (getattr(g, "geoms", None) or [g]) if x.geom_type == "LineString" and len(x.coords) > 1]
def merged(gs):
    m = linemerge([p for g in gs for p in lines(g)]); return lines(m)
def d(g, close=False):
    """An SVG path of whole units, each point relative to the last."""
    s, px, py = "", 0, 0
    for i, (x, y) in enumerate(g.coords):
        x, y = round(x), round(y)
        if i == 0: s = f"M{x} {y}l"
        elif (x, y) != (px, py): s += f"{x - px} {y - py} "
        px, py = x, y
    return s.rstrip().replace(" -", "-") + ("z" if close else "") if not s.endswith("l") else ""
def area(gs, least, tol):
    parts = []
    for g in gs:
        for p in getattr(g, "geoms", [g]):
            if p.geom_type == "Polygon" and p.area >= least:
                p = p.simplify(tol)
                if p.geom_type == "Polygon" and not p.is_empty: parts.append(d(p.exterior, True) + "".join(d(h, True) for h in p.interiors if box(*h.bounds).area > least))
    return "".join(parts)

CLASS = {"motorway": "a", "trunk": "a", "primary": "b", "secondary": "c", "tertiary": "d", "residential": "e", "unclassified": "e", "living_street": "e"}
roads, named, shields = defaultdict(list), defaultdict(list), defaultdict(list)
for r in get("roads", "theme=transportation/type=segment", ["geometry", "names", "class", "subtype", "subclass", "routes"]):
    k = CLASS.get(r["class"]) if r["subtype"] == "road" else None
    if not k: continue
    g = project(r["geometry"]).intersection(AREA)
    if g.is_empty: continue
    link = r["subclass"] == "link"
    roads["l" if link and k in "ab" else k].append(g)
    if name(r) and not link: named[k, name(r)].append(g)
    for x in (r["routes"] or []) if k in "ab" and not link else []:
        if x["ref"] and x["network"] in ("US:I", "US:US", "US:TX:Loop", "US:TX"): shields[("I-" if x["network"] == "US:I" else "") + x["ref"]].append(g)

water = [(r, project(r["geometry"]).intersection(AREA)) for r in get("water", "theme=base/type=water", ["geometry", "names", "subtype", "class"]) if r["subtype"] in ("river", "lake", "reservoir", "water", "pond")]
land = [project(r["geometry"]).intersection(AREA) for r in get("land", "theme=base/type=land_use", ["geometry", "names", "subtype", "class"]) if (r["subtype"] in ("park", "golf") and r["class"] in ("park", "golf_course")) or r["subtype"] == "protected"]
rivers = [g for r, g in water if r["subtype"] == "river" and name(r) and "Line" in g.geom_type]
places = []
for r in get("places", "theme=divisions/type=division", ["geometry", "names", "subtype", "population"]):
    p = project(r["geometry"]); n = name(r)
    if n and AREA.contains(p) and r["subtype"] in ("locality", "neighborhood", "macrohood"):
        rank = 0 if n == "San Antonio" else 1 if (r["population"] or 0) > 2500 else 2 if r["subtype"] != "locality" else 3
        if rank < 3: places.append([round(p.x), round(p.y), rank, n])

def spots(gs, every):
    """Where a road's number stands: along its longest pieces, never close together."""
    kept = []
    for l in sorted(merged(gs), key=lambda x: -x.length):
        for i in range(max(1, int(l.length // every))):
            p = l.interpolate(l.length * (i + .5) / max(1, int(l.length // every)))
            if all(math.hypot(p.x - a, p.y - b) > every * .7 for a, b in kept) and l.length > 300: kept.append((round(p.x), round(p.y)))
    return kept
base = {"release": release, "water": area([g for _, g in water], 1500, 3), "park": area(land, 6000, 5), "river": "".join(d(l.simplify(3)) for l in merged(rivers)),
  **{k: "".join(d(l.simplify(t)) for l in merged(roads[k])) for k, t in (("a", 2.5), ("l", 2.5), ("b", 3), ("c", 4))},
  "places": sorted(places, key=lambda x: x[2]), "shields": []}
for k, g in sorted(shields.items(), key=lambda kv: (not kv[0].startswith("I-"), kv[0])):                # interstates first; a road that shares one shows its number only once
    base["shields"] += [[x, y, k] for x, y in spots(g, 3000) if all(math.hypot(x - a, y - b) > 500 for a, b, _ in base["shields"])]
json.dump(base, open(out + "/base.json", "w"), separators=(",", ":"), ensure_ascii=False)

tiles = defaultdict(lambda: {"d": "", "e": "", "n": []})
def cut(g):
    x0, y0, x1, y1 = (int(v // TILE) for v in g.bounds)
    for x in range(x0, x1 + 1):
        for y in range(y0, y1 + 1):
            c = g.intersection(box(x * TILE, y * TILE, (x + 1) * TILE, (y + 1) * TILE)) if (x0, y0) != (x1, y1) else g
            for l in lines(c): yield (x, y), l
for k, t in (("d", 1.5), ("e", 1.5)):
    for l in merged(roads[k]):
        for at, c in cut(l): tiles[at][k] += d(c.simplify(t))
for (k, n), gs in named.items():
    best = {}
    for l in merged(gs):
        for at, c in cut(l):
            q = list(c.simplify(8).coords)
            for (ax, ay), (bx, by) in zip(q, q[1:]):
                w = math.hypot(bx - ax, by - ay)
                if w > 40 and w > best.get(at, (0,))[0]:
                    a = math.degrees(math.atan2(by - ay, bx - ax)); a = a - 180 if a > 90 else a + 180 if a <= -90 else a
                    best[at] = (w, [round((ax + bx) / 2), round((ay + by) / 2), round(a), round(w), "abcde".index(k), n])
    for at, (_, v) in best.items(): tiles[at]["n"].append(v)
for (x, y), v in tiles.items():
    v["n"].sort(key=lambda a: (a[4], -a[3])); json.dump(v, open(f"{out}/t/{x}_{y}.json", "w"), separators=(",", ":"), ensure_ascii=False)
json.dump(sorted(f"{x}_{y}" for x, y in tiles), open(out + "/tiles.json", "w"), separators=(",", ":"))
print(len(tiles), "tiles;", len(places), "places;", len(base["shields"]), "road numbers")

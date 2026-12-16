#!/usr/bin/env python3
"""B60: write a SYNTHETIC road grid as OSM XML for checking the real OSRM engine against the routing adapter.

The grid sits at Null Island (0,0) on purpose: it is not San Antonio and must never be read as a road measurement
of any real place. Six by six intersections, 0.01 degrees apart, every street two-way residential. Because every
segment is a straight line between known nodes, the expected road distance of a path is known exactly.
Usage: synthetic-grid.py OUT.osm
"""
import sys

N, STEP = 6, 0.01
out = sys.argv[1]
nodes, ways = [], []
nid = lambda r, c: 1 + r * N + c
for r in range(N):
    for c in range(N):
        nodes.append(f'  <node id="{nid(r, c)}" version="1" lat="{r * STEP:.6f}" lon="{c * STEP:.6f}"/>')
wid = 1000
for r in range(N):
    refs = "".join(f'<nd ref="{nid(r, c)}"/>' for c in range(N))
    ways.append(f'  <way id="{wid}" version="1">{refs}<tag k="highway" v="residential"/><tag k="name" v="Synthetic Row {r}"/></way>'); wid += 1
for c in range(N):
    refs = "".join(f'<nd ref="{nid(r, c)}"/>' for r in range(N))
    ways.append(f'  <way id="{wid}" version="1">{refs}<tag k="highway" v="residential"/><tag k="name" v="Synthetic Column {c}"/></way>'); wid += 1
with open(out, "w") as f:
    f.write('<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6" generator="relaygrid-synthetic-grid">\n')
    f.write("\n".join(nodes + ways))
    f.write("\n</osm>\n")
print(f"wrote {len(nodes)} nodes, {len(ways)} ways to {out}")

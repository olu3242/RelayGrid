import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fit, gather, MAP_CREDIT, MAP_VERSION, onMap, place, tilesFor, within, WORLD } from "@/lib/map";

const base = JSON.parse(readFileSync("public/map/base.json", "utf8")) as { release: string; places: [number, number, number, string][]; shields: [number, number, string][]; a: string };
describe("street map", () => {
  it("the app and the map files use the same coordinates", () => {
    const city = base.places.find((p) => p[3] === "San Antonio")!, c = place(29.4246, -98.4951);
    expect(Math.hypot(city[0] - c.x, city[1] - c.y)).toBeLessThan(400);                                     // about 1 km
    expect(base.release.startsWith(MAP_VERSION)).toBe(true); expect(base.shields.map((s) => s[2])).toEqual(expect.arrayContaining(["I-10", "I-35", "I-37", "I-410", "1604", "281"]));
    const here = JSON.parse(readFileSync(`public/map/t/${Math.floor(c.x / 1600)}_${Math.floor(c.y / 1600)}.json`, "utf8")) as { n: [number, number, number, number, number, string][] };
    expect(here.n.map((n) => n[5])).toContain("West Commerce Street");
    expect(MAP_CREDIT).toContain("OpenStreetMap");                                                           // the licence asks for it
  });
  it("a view shows every place, stays on the map and asks only for files that exist", () => {
    const at = [place(29.42, -98.49), place(29.61, -98.39)];
    for (const size of [{ w: 262, h: 480 }, { w: 280, h: 320 }, { w: 1000, h: 500 }]) {                                          // in pixels: clear of the zoom buttons (right) and the credit (below)
      const b = fit(at, size), u = b.w / size.w;
      for (const p of at) { expect((p.x - b.x) / u).toBeGreaterThan(20); expect((b.x + b.w - p.x) / u).toBeGreaterThan(72); expect((p.y - b.y) / u).toBeGreaterThan(20); expect((b.y + b.h - p.y) / u).toBeGreaterThan(50); }
    }
    for (const v of [{ x: -5000, y: -5000, w: 10, h: 10 }, { x: 99999, y: 99999, w: 99999, h: 99999 }]) { const w = within(v, 1.5); expect(w.x).toBeGreaterThanOrEqual(0); expect(w.x + w.w).toBeLessThanOrEqual(WORLD.w + 1); expect(w.y + w.h).toBeLessThanOrEqual(WORLD.h + 1); expect(w.w / w.h).toBeCloseTo(1.5); }
    expect(tilesFor(within({ x: 0, y: 0, w: 99999, h: 1 }, 1.5), 800)).toEqual([]);
    const corners = [[0, 0], [WORLD.w, WORLD.h], [12000, 15000]].flatMap(([x, y]) => tilesFor(within({ x: x! - 500, y: y! - 500, w: 1000, h: 700 }, 1.5), 800));
    expect(corners.length).toBeGreaterThan(2); for (const t of corners) expect(existsSync(`public/map/t/${t}.json`), t).toBe(true);
  });
  it("places at one door share a pin; places elsewhere are not on the map", () => {
    expect(gather([{ x: 0, y: 0 }, { x: 3, y: 0 }, { x: 90, y: 0 }], 10).map((g) => g.all.length)).toEqual([2, 1]);
    expect(onMap(29.42, -98.49)).toBe(true); expect(onMap(32.77, -96.8)).toBe(false); expect(onMap(NaN, NaN)).toBe(false);
  });
});

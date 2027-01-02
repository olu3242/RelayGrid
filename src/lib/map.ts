/** The street map: our own files under public/map (scripts/map/build.py), so no map company sees where a parcel goes. Units are about 2.8 m; the numbers match the script. */
export const MAP_VERSION = "2026-12-16";
const WEST = -98.85, SOUTH = 29.17, EAST = -98.17, NORTH = 29.8, K = 40000, KX = K * Math.cos((29.5 * Math.PI) / 180);
export const TILE = 1600, WORLD = { w: (EAST - WEST) * KX, h: (NORTH - SOUTH) * K };
export const MAP_CREDIT = "© OpenStreetMap contributors, Overture Maps Foundation";

export interface MapPoint {
  id: string; lat: number; lng: number; title: string; detail?: string; href?: string;
  /** pickup square, drop-off circle, waiting for a route, a courier who shares where they are */
  kind: "pickup" | "dropoff" | "waiting" | "courier" | "zone"; n?: number; done?: boolean; line?: string;
}
/** Joins places in the order they are visited. Straight lines: the order, not the streets driven. */
export interface MapLine { id: string; name: string; points: [lat: number, lng: number][] }
export interface Box { x: number; y: number; w: number; h: number }

export const onMap = (lat: number, lng: number) => lat > SOUTH && lat < NORTH && lng > WEST && lng < EAST;
export const place = (lat: number, lng: number) => ({ x: (lng - WEST) * KX, y: (NORTH - lat) * K });

const CLOSEST = 170, clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
/** Keeps a view inside the map, never closer than about 500 m across, in the shape of its frame. */
export function within(b: Box, ratio: number): Box {
  const most = Math.min(WORLD.w, WORLD.h * ratio), w = clamp(b.w, CLOSEST, most), h = w / ratio, cx = b.x + b.w / 2, cy = b.y + b.h / 2;
  return { w, h, x: clamp(cx - w / 2, 0, WORLD.w - w), y: clamp(cy - h / 2, 0, WORLD.h - h) };
}
/** Kept free at the edges, in pixels: half a pin, and on the right the zoom buttons, below the map credit. */
const EDGE = { left: 26, top: 26, right: 78, bottom: 58 };
/** The closest view that shows every place clear of the buttons; the middle of the city when there is none. */
export function fit(places: { x: number; y: number }[], size: { w: number; h: number }): Box {
  const ratio = size.w / size.h || 1.6;
  if (!places.length) { const c = place(29.4252, -98.4946); return within({ x: c.x - 4000, y: c.y - 4000 / ratio, w: 8000, h: 8000 / ratio }, ratio); }
  const xs = places.map((p) => p.x), ys = places.map((p) => p.y), x = Math.min(...xs), y = Math.min(...ys), cw = Math.max(...xs) - x, ch = Math.max(...ys) - y;
  const free = { w: Math.max(.3, 1 - (EDGE.left + EDGE.right) / (size.w || 1)), h: Math.max(.3, 1 - (EDGE.top + EDGE.bottom) / (size.h || 1)) };
  const w = Math.max((cw * 1.08) / free.w, ((ch * 1.08) / free.h) * ratio, 900), h = w / ratio;
  return within({ x: x + cw / 2 - w * (EDGE.left / (size.w || 1) + free.w / 2), y: y + ch / 2 - h * (EDGE.top / (size.h || 1) + free.h / 2), w, h }, ratio);
}
/** The street tiles a view needs. None from far away, where small streets would only be noise. */
export function tilesFor(b: Box, px: number): string[] {
  if (b.w / px > 9) return [];
  const out: string[] = [];
  for (let x = Math.floor(b.x / TILE); x <= Math.floor((b.x + b.w) / TILE); x++) for (let y = Math.floor(b.y / TILE); y <= Math.floor((b.y + b.h) / TILE); y++) if (x >= 0 && y >= 0 && x * TILE < WORLD.w && y * TILE < WORLD.h) out.push(`${x}_${y}`);
  return out;
}
/** Places closer together than a fingertip share one pin. */
export function gather<T extends { x: number; y: number }>(places: T[], reach: number): { x: number; y: number; all: T[] }[] {
  const out: { x: number; y: number; all: T[] }[] = [];
  for (const p of places) { const near = out.find((g) => Math.hypot(g.x - p.x, g.y - p.y) < reach); if (near) near.all.push(p); else out.push({ x: p.x, y: p.y, all: [p] }); }
  return out;
}

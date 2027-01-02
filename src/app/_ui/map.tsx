"use client";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { fit, gather, MAP_CREDIT, MAP_VERSION, onMap, place, tilesFor, within, type Box, type MapLine, type MapPoint } from "@/lib/map";

type Label = [x: number, y: number, turn: number, length: number, road: number, name: string];
interface Base { water: string; park: string; river: string; a: string; b: string; c: string; l: string; places: [number, number, number, string][]; shields: [number, number, string][] }
interface Tile { d: string; e: string; n: Label[] }
const kept = new Map<string, Promise<unknown>>();                       // one download per file for as long as the app is open
function load<T>(file: string): Promise<T> {
  const old = kept.get(file); if (old) return old as Promise<T>;
  const p = fetch(`/map/${file}.json?v=${MAP_VERSION}`).then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json() as Promise<T>; });
  kept.set(file, p); p.catch(() => kept.delete(file)); return p;
}

const KINDS = { pickup: "Pickup", dropoff: "Drop-off", waiting: "Waiting for a route", courier: "Courier, shared place", zone: "Delivery zone, about its middle" } as const;
const PIN = { pickup: "rounded-md bg-cloud text-white", dropoff: "rounded-full bg-accent text-white", waiting: "rounded-full bg-warn text-white", courier: "rounded-full bg-lime text-cloud", zone: "rounded-full bg-info text-white" } as const;

/** Streets, drawn once; moving the map only changes the frame around them. */
const pick = (wanted: string, all: Record<string, Tile>) => (wanted ? wanted.split(",") : []).flatMap((t) => (all[t] ? [all[t]] : []));
const Ground = memo(function Ground({ base, all, wanted, near }: { base: Base | null; all: Record<string, Tile>; wanted: string; near: boolean }) {
  const tiles = pick(wanted, all);
  const road = (d: string, color: string, width: number, key?: string | number) => <path key={key} d={d} fill="none" stroke={color} strokeWidth={width} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />;
  if (!base) return null;
  const k = near ? 1.9 : 1;
  return <>
    <path d={base.park} fill="#D5EBC4" /><path d={base.water} fill="#A9D3EE" />{road(base.river, "#A9D3EE", near ? 3 : 1.2)}
    {tiles.map((t, i) => road(t.e, "#D2D6CB", near ? 5 : 1, `e${i}`))}{near && tiles.map((t, i) => road(t.e, "#FFFFFF", 3.4, `w${i}`))}
    {tiles.map((t, i) => road(t.d, "#C3C8BA", near ? 7 : 2.2, `d${i}`))}{tiles.map((t, i) => road(t.d, "#FFFFFF", near ? 5 : 1.2, `v${i}`))}
    {road(base.c, "#BFC4B5", 2 * k + 1)}{road(base.c, "#FFFFFF", 2 * k - .4)}{road(base.b, "#D9A94A", 2.4 * k + 1.2)}{road(base.b, "#FFE7AE", 2.4 * k)}
    {road(base.l, "#E08A4A", 1.6 * k)}{road(base.a, "#D46E26", 3 * k + 1.4)}{road(base.a, "#FFB784", 3 * k)}
  </>;
});

/** Names: towns from far away, neighbourhoods closer, streets closest. Each is skipped when it would touch one that is already there. */
function Names({ base, tiles, view, px }: { base: Base; tiles: Tile[]; view: Box; px: number }) {
  const u = view.w / px, taken: [number, number, number, number][] = [], out: React.ReactNode[] = [];
  const free = (x: number, y: number, w: number, h: number) => {
    if (x + w < view.x || x - w > view.x + view.w || y + h < view.y || y - h > view.y + view.h || taken.some(([a, b, c, d]) => Math.abs(a - x) < c + w && Math.abs(b - y) < d + h)) return false;
    taken.push([x, y, w, h]); return true;
  };
  const halo = { paintOrder: "stroke", stroke: "#FFFFFF", strokeWidth: 3.5 * u, strokeLinejoin: "round" as const };
  for (const [x, y, rank, name] of base.places) {
    if (rank === 2 ? u > 7 || u < 1.2 : rank === 0 ? u < 5 : false) continue;
    const size = (rank === 0 ? 16 : rank === 1 ? 13 : 12) * u;
    if (free(x, y, name.length * size * .3, size * .7)) out.push(<text key={`p${name}${x}`} x={x} y={y} textAnchor="middle" dominantBaseline="middle" fontSize={size} fontWeight={rank < 2 ? 650 : 500} fill={rank < 2 ? "#14170F" : "#545A4D"} {...halo}>{name}</text>);
  }
  for (const [x, y, n] of base.shields) {
    const w = (n.length * 7 + 9) * u, h = 16 * u;
    if (free(x, y, w / 2 + 4 * u, h / 2 + 4 * u)) out.push(<g key={`s${n}${x}`}><rect x={x - w / 2} y={y - h / 2} width={w} height={h} rx={4 * u} fill={n.startsWith("I-") ? "#1D56C4" : "#FFFFFF"} stroke={n.startsWith("I-") ? "#FFFFFF" : "#545A4D"} strokeWidth={u} /><text x={x} y={y + .5 * u} textAnchor="middle" dominantBaseline="middle" fontSize={11 * u} fontWeight={650} fill={n.startsWith("I-") ? "#FFFFFF" : "#14170F"}>{n}</text></g>);
  }
  if (u < 3.2) for (const [x, y, turn, length, road, name] of tiles.flatMap((t) => t.n).sort((a, b) => a[4] - b[4])) {
    if (u > 1.6 && road > 3) break;
    const size = 11.5 * u, w = name.length * size * .29, a = Math.abs((turn * Math.PI) / 180);
    if (w * 2 < length * 1.15 && free(x, y, w * Math.cos(a) + 5 * u, w * Math.sin(a) + 7 * u)) out.push(<text key={`n${name}${x}${y}`} transform={`translate(${x} ${y}) rotate(${turn})`} textAnchor="middle" dominantBaseline="middle" fontSize={size} fontWeight={500} fill="#373C31" {...halo}>{name}</text>);
  }
  return <>{out}</>;
}

/** Where things are. Drag with a mouse, two fingers on a phone (one finger scrolls the page), buttons or the keyboard; the same places stand in a list below. */
export function DeliveryMap({ label, points, lines = [], empty = "Nothing to show on the map yet.", tall = false }: { label: string; points: MapPoint[]; lines?: MapLine[]; empty?: string; tall?: boolean }) {
  const frame = useRef<HTMLDivElement>(null), [size, setSize] = useState({ w: 0, h: 0 }), [view, setView] = useState<Box | null>(null), [route, setRoute] = useState(""), [open, setOpen] = useState<string | null>(null);
  const [base, setBase] = useState<Base | null>(null), [tiles, setTiles] = useState<Record<string, Tile>>({}), [lost, setLost] = useState(false);
  useEffect(() => { const el = frame.current!, o = new ResizeObserver(([e]) => { const r = e!.contentRect; if (r.width && r.height) setSize({ w: Math.round(r.width), h: Math.round(r.height) }); }); o.observe(el); return () => o.disconnect(); }, []);

  const here = useMemo(() => points.filter((p) => onMap(p.lat, p.lng)).map((p) => ({ ...p, ...place(p.lat, p.lng) })), [points]);
  const shown = here.filter((p) => !route || p.line === route), ratio = size.w / size.h || 1.6, px = size.w || 1;
  const box = view ? within(view, ratio) : fit(shown, size), u = box.w / px, need = size.w ? tilesFor(box, px) : [], wanted = need.join();
  useEffect(() => { if (size.w) load<Base>("base").then(setBase, () => setLost(true)); }, [size.w]);
  useEffect(() => {
    let on = true;
    for (const t of wanted ? wanted.split(",") : []) load<Tile>(`t/${t}`).then((v) => on && setTiles((old) => (old[t] ? old : { ...old, [t]: v })), () => undefined);   // a missing tile leaves the main roads
    return () => { on = false; };
  }, [wanted]);

  const now = useRef(box); useEffect(() => { now.current = box; });
  const zoom = (by: number, at?: { x: number; y: number }) => { const b = now.current, c = at ?? { x: b.x + b.w / 2, y: b.y + b.h / 2 }; setView(within({ x: c.x - (c.x - b.x) * by, y: c.y - (c.y - b.y) * by, w: b.w * by, h: b.h * by }, ratio)); };
  const pan = (dx: number, dy: number) => { const b = now.current; setView(within({ ...b, x: b.x + dx, y: b.y + dy }, ratio)); };
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const spot = (e: { clientX: number; clientY: number }) => { const r = frame.current!.getBoundingClientRect(), b = now.current; return { x: b.x + ((e.clientX - r.left) / r.width) * b.w, y: b.y + ((e.clientY - r.top) / r.height) * b.h }; };
  const zoomNow = useRef(zoom); useEffect(() => { zoomNow.current = zoom; });
  useEffect(() => {                                                     // with Ctrl or Cmd, as on other maps, so that plain scrolling still scrolls the page
    const el = frame.current!, wheel = (e: WheelEvent) => { if (!e.ctrlKey && !e.metaKey) return; e.preventDefault(); zoomNow.current(Math.exp(Math.max(-60, Math.min(60, e.deltaY)) / 150), spot(e)); };
    el.addEventListener("wheel", wheel, { passive: false }); return () => el.removeEventListener("wheel", wheel);
  }, []);
  const move = (e: React.PointerEvent) => {
    const all = fingers.current, old = all.get(e.pointerId); if (!old) return;
    const b = now.current, k = b.w / px, next = { x: e.clientX, y: e.clientY };
    if (e.pointerType === "touch" && all.size < 2) { all.set(e.pointerId, next); return; }
    const rest = [...all].find(([i]) => i !== e.pointerId)?.[1];
    if (!rest) pan((old.x - next.x) * k, (old.y - next.y) * k);
    else { const far = (p: { x: number; y: number }) => Math.max(20, Math.hypot(p.x - rest.x, p.y - rest.y)); const by = far(old) / far(next), mid = spot({ clientX: (next.x + rest.x) / 2, clientY: (next.y + rest.y) / 2 });
      setView(within({ x: mid.x - (mid.x - b.x) * by + ((old.x - next.x) / 2) * k, y: mid.y - (mid.y - b.y) * by + ((old.y - next.y) / 2) * k, w: b.w * by, h: b.h * by }, ratio)); }
    all.set(e.pointerId, next); e.preventDefault();
  };
  const keys = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget) { if (e.key === "Escape") setOpen(null); return; }
    const s = box.w / 6, act = { ArrowLeft: () => pan(-s, 0), ArrowRight: () => pan(s, 0), ArrowUp: () => pan(0, -s), ArrowDown: () => pan(0, s), "+": () => zoom(.6), "=": () => zoom(.6), "-": () => zoom(1.7), Escape: () => setOpen(null) }[e.key];
    if (act) { e.preventDefault(); act(); }
  };

  const pins = gather(shown, 32 * u).map((g) => ({ ...g, id: g.all.map((p) => p.id).join() })), chosen = pins.find((g) => g.id === open);
  const away = points.length - here.length, kinds = (Object.keys(KINDS) as (keyof typeof KINDS)[]).filter((k) => here.some((p) => p.kind === k));
  const control = "grid h-11 w-11 place-items-center bg-white text-xl font-semibold text-cloud hover:bg-page";
  const left = (x: number) => `${((x - box.x) / box.w) * 100}%`, top = (y: number) => `${((y - box.y) / box.h) * 100}%`;
  return (
    <figure className="min-w-0">
      {(lines.length > 1 || (points.some((x) => x.line) && points.some((x) => !x.line))) && <label className="mb-3 max-w-sm">Show<select value={route} onChange={(e) => { setRoute(e.target.value); setView(null); setOpen(null); }}><option value="">Everything</option>{lines.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>}
      <div ref={frame} role="group" tabIndex={0} aria-label={`${label}. Arrow keys move the map, plus and minus zoom. The same places are in the list below.`} onKeyDown={keys}
        onPointerDown={(e) => { if ((e.target as Element).closest("button,a,[data-note]")) return; fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (e.pointerType === "mouse") e.currentTarget.setPointerCapture(e.pointerId); }}
        onPointerMove={move} onPointerUp={(e) => fingers.current.delete(e.pointerId)} onPointerCancel={(e) => fingers.current.delete(e.pointerId)} onPointerLeave={(e) => fingers.current.delete(e.pointerId)}
        onDoubleClick={(e) => { if (!(e.target as Element).closest("button,a,[data-note]")) zoom(.5, spot(e)); }}
        className={`relative isolate w-full touch-pan-y cursor-grab select-none overflow-hidden rounded-xl border border-cloud/20 bg-[#F3F4EE] outline-none focus-visible:outline-2 focus-visible:outline-accent active:cursor-grabbing ${tall ? "h-[60vh] max-h-[640px] min-h-80" : "h-80 md:h-96"}`}>
        {size.w > 0 && <svg viewBox={`${box.x} ${box.y} ${box.w} ${box.h}`} className="absolute inset-0 h-full w-full" aria-hidden="true">
          <Ground base={base} all={tiles} wanted={wanted} near={u < 2.4} />{base && <Names base={base} tiles={pick(wanted, tiles)} view={box} px={px} />}
          {lines.filter((l) => !route || l.id === route).map((l) => { const at = l.points.filter(([a, b]) => onMap(a, b)).map(([a, b]) => place(a, b)), d = at.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(0)} ${p.y.toFixed(0)}`).join("");
            return at.length > 1 && <g key={l.id} fill="none" strokeLinejoin="round" strokeLinecap="round"><path d={d} stroke="#FFFFFF" strokeWidth="6.5" vectorEffect="non-scaling-stroke" /><path d={d} stroke="#1D56C4" strokeWidth="3.5" strokeDasharray="1 7" vectorEffect="non-scaling-stroke" /></g>; })}
        </svg>}
        {size.w > 0 && pins.map((g) => { const p = g.all[0]!, many = g.all.length > 1, done = g.all.every((x) => x.done), name = many ? `${g.all.length} places: ${g.all.map((x) => x.title).join("; ")}` : `${KINDS[p.kind]}${p.n ? ` ${p.n}` : ""}: ${p.title}${done ? ", done" : ""}`;
          return <button key={g.id} type="button" aria-label={name} aria-expanded={open === g.id} onClick={() => setOpen(open === g.id ? null : g.id)} style={{ left: left(g.x), top: top(g.y) }}
            className={`absolute z-10 grid h-7 min-w-7 -translate-x-1/2 -translate-y-1/2 place-items-center border-2 border-white px-1 text-xs font-bold shadow-md transition-transform hover:scale-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cloud ${done ? "rounded-full bg-white text-signal ring-1 ring-signal" : PIN[p.kind]} ${open === g.id ? "z-20 scale-110" : ""}`}>
            {many ? <span>{g.all.length}<span className="font-normal">×</span></span> : done ? "✓" : p.kind === "courier" ? "●" : p.n ?? (p.kind === "pickup" ? "P" : p.kind === "dropoff" ? "D" : p.kind === "zone" ? "Z" : "!")}</button>; })}
        {chosen && <div data-note className="absolute inset-x-3 bottom-8 z-30 max-h-[55%] cursor-auto select-text overflow-y-auto rounded-xl border border-cloud/15 bg-white p-3 pr-12 text-sm shadow-xl sm:right-auto sm:max-w-sm">
          <ul className="space-y-2">{chosen.all.map((p) => <li key={p.id}><p className="font-semibold">{p.href ? <a href={p.href} className="text-accent underline underline-offset-4">{p.title}</a> : p.title}</p><p className="text-soft">{KINDS[p.kind]}{p.n ? ` · stop ${p.n}` : ""}{p.done ? " · done" : ""}{p.detail ? ` · ${p.detail}` : ""}</p></li>)}</ul>
          <button type="button" aria-label="Close" onClick={() => setOpen(null)} className="absolute right-1 top-1 grid h-10 w-10 place-items-center rounded-full text-lg hover:bg-page">×</button></div>}
        <div className="absolute right-3 top-3 z-20 divide-y divide-cloud/15 overflow-hidden rounded-lg border border-cloud/25 shadow-md"><button type="button" className={control} aria-label="Zoom in" onClick={() => zoom(.6)}>+</button><button type="button" className={control} aria-label="Zoom out" onClick={() => zoom(1.7)}>−</button>
          <button type="button" className={control} aria-label="Show all places" onClick={() => { setView(null); setOpen(null); }}><svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M2 6V2h4M12 2h4v4M16 12v4h-4M6 16H2v-4" /></svg></button></div>
        {!here.length && <p className="pointer-events-none absolute left-3 top-3 z-20 max-w-[70%] rounded-lg bg-white px-3 py-2 text-sm text-soft shadow-md">{empty}</p>}
        {lost && <p role="status" className="absolute left-3 top-3 z-20 rounded-lg bg-white px-3 py-2 text-sm text-soft shadow-md">The streets did not load. The places are still right.</p>}
        <span className="pointer-events-none absolute bottom-0 right-0 z-10 rounded-tl-md bg-white/90 px-1.5 text-[11px] leading-5 text-soft">{MAP_CREDIT}</span>
      </div>
      {here.length > 0 && <figcaption className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-soft">{kinds.map((k) => <span key={k} className="inline-flex items-center gap-1.5"><span aria-hidden="true" className={`h-3 w-3 ${PIN[k]}`} />{KINDS[k]}</span>)}
        {lines.length > 0 && <span>Dotted lines show the order of stops, not the streets driven.</span>}</figcaption>}
      {away > 0 && <p className="mt-2 text-xs text-warn">{away === 1 ? "1 place is" : `${away} places are`} outside the San Antonio map.</p>}
      {points.length > 0 && <details className="mt-2 text-sm"><summary className="cursor-pointer py-1 font-semibold text-accent">List of places ({points.length})</summary>
        <ul className="mt-2 space-y-2">{points.map((p) => <li key={p.id}><span className="font-semibold">{p.href ? <a href={p.href} className="text-accent underline-offset-4 hover:underline">{p.title}</a> : p.title}</span><span className="block text-soft">{KINDS[p.kind]}{p.n ? ` · stop ${p.n}` : ""}{p.done ? " · done" : ""}{p.detail ? ` · ${p.detail}` : ""}</span></li>)}</ul></details>}
    </figure>
  );
}

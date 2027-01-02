import type { MapLine, MapPoint } from "@/lib/map";

type Query = <T extends object>(sql: string, params?: unknown[]) => Promise<T[]>;
const ref = (id: string, r: string | null) => r ?? `Order ${id.slice(0, 8)}`;
const words = (s: string) => s.replaceAll("_", " ");

/** Everything under way now: routes with their stops, orders without a route, and couriers who chose to share where they are. Row rules decide what the reader gets. */
export async function liveMap(q: Query): Promise<{ points: MapPoint[]; lines: MapLine[] }> {
  const [stops, waiting, couriers] = [
    await q<{ route: string; seq: number; kind: "pickup" | "dropoff"; order: string; ref: string | null; address: string; lat: string; lng: string; done: boolean; status: string; courier: string | null; route_status: string }>(
      `select s.route_id::text route, s.seq, s.kind, s.order_id::text "order", o.merchant_reference ref, s.address, s.lat, s.lng, s.completed_at is not null done, o.status, public.person_name(r.courier_user_id) courier, r.status route_status
         from public.route_stops s join public.routes r on r.id = s.route_id join public.delivery_orders o on o.id = s.order_id and o.route_id = r.id
        where r.status in ('planned','offered','assigned','in_progress') and r.planned_start > now() - interval '2 days' order by r.planned_start, s.route_id, s.seq limit 400`),
    await q<{ id: string; ref: string | null; address: string; lat: string; lng: string; to: string }>(
      `select id::text, merchant_reference ref, pickup_address address, pickup_lat lat, pickup_lng lng, dropoff_address "to" from public.delivery_orders
        where status = 'ready_for_pickup' and route_id is null and pickup_lat is not null and pickup_lng is not null order by created_at limit 100`),
    await q<{ id: string; name: string | null; lat: string; lng: string; at: Date; route: string }>("select courier_user_id::text id, public.person_name(courier_user_id) name, lat, lng, at, route_id::text route from public.courier_positions where at > now() - interval '2 hours'"),
  ];
  const lines = new Map<string, MapLine>();
  for (const s of stops) { const l = lines.get(s.route) ?? { id: s.route, name: `Route ${s.route.slice(0, 8)}, ${s.courier ?? "no courier yet"} (${words(s.route_status)})`, points: [] }; l.points.push([Number(s.lat), Number(s.lng)]); lines.set(s.route, l); }
  return { lines: [...lines.values()], points: [
    ...couriers.map((c): MapPoint => ({ id: `c${c.id}`, kind: "courier", lat: Number(c.lat), lng: Number(c.lng), line: c.route, title: c.name ?? "Courier", detail: `about 100 m accurate, ${new Date(c.at).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" })}` })),
    ...stops.map((s): MapPoint => ({ id: `s${s.route}-${s.seq}`, kind: s.kind, n: s.seq, done: s.done, line: s.route, lat: Number(s.lat), lng: Number(s.lng), title: ref(s.order, s.ref), detail: `${s.address}, ${words(s.status)}${s.courier ? `, ${s.courier}` : ""}`, href: `/app/orders/${s.order}` })),
    ...waiting.map((w): MapPoint => ({ id: `w${w.id}`, kind: "waiting", lat: Number(w.lat), lng: Number(w.lng), title: ref(w.id, w.ref), detail: `${w.address}, to ${w.to}`, href: `/app/orders/${w.id}` })),
  ] };
}

/** A shop's own open deliveries: where each goes. */
export async function shopMap(q: Query, org: string): Promise<MapPoint[]> {
  const rows = await q<{ id: string; ref: string | null; status: string; pickup_address: string; plat: string | null; plng: string | null; dropoff_address: string; lat: string | null; lng: string | null }>(
    `select id::text, merchant_reference ref, status, pickup_address, pickup_lat plat, pickup_lng plng, dropoff_address, dropoff_lat lat, dropoff_lng lng from public.delivery_orders
      where organization_id = $1 and status in ('confirmed','ready_for_pickup','planned','offered','assigned','arrived_pickup','picked_up','in_transit','arrived_dropoff','on_hold') order by created_at desc limit 100`, [org]);
  const shops = new Map<string, MapPoint>();
  for (const r of rows) if (r.plat && r.plng) shops.set(r.pickup_address, { id: `p${r.pickup_address}`, kind: "pickup", lat: Number(r.plat), lng: Number(r.plng), title: r.pickup_address, detail: "where couriers collect" });
  return [...shops.values(), ...rows.filter((r) => r.lat && r.lng).map((r): MapPoint => ({ id: r.id, kind: "dropoff", lat: Number(r.lat), lng: Number(r.lng), title: ref(r.id, r.ref), detail: `${r.dropoff_address}, ${words(r.status)}`, href: `/app/orders/${r.id}` }))];
}

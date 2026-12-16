/**
 * B69 — seven-day integrated operating rehearsal (synthetic San Antonio). One model per run:
 *   RG_CLOCK="2027-02-07 12:00:00" REHEARSAL_MODEL=A scripts/with-db.sh npx tsx scripts/rehearsal/seven-day.ts
 * (scripts/rehearsal/run.sh runs all three). The disposable database runs under a controlled clock (libfaketime, see
 * with-db.sh), so offer expiry, SLAs, recurring generation, settlement periods and ageing all see simulated time.
 * Every business step goes through the application's RPCs and services; fixtures create only identities (merchants,
 * couriers) and recurring schedules through their own RPC. Distances are APPROXIMATE (no road network); payments are the
 * simulated provider; notifications are captured only; screening is synthetic. Nothing here is real external evidence.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import pg from "pg";
import { closePool, withService, withUser, type Q } from "@/server/db";
import { dispatchRoute, planTerritory, quoteDraftOrder } from "@/server/services/operations";
import { tick } from "@/server/worker";
import { OsrmRouting } from "@/server/adapters/routing";
import { SimulatedPaymentProvider, SimulatedScreeningProvider } from "@/server/adapters/payments";

// ---------------------------------------------------------------- model, clock, rng
type Model = "A" | "B" | "C";
const MODEL = (process.env.REHEARSAL_MODEL ?? "A") as Model;
const SEED = Number(process.env.REHEARSAL_SEED ?? 7);
const CFG = {
  A: { merchants: 3, daily: [10, 15], couriers: ["founder"], label: "LEAN: 3 merchants, 10–15/day, founder-operated" },
  B: { merchants: 6, daily: [25, 40], couriers: ["founder", "flex1", "flex2"], label: "MIXED: 6 merchants, 25–40/day, founder + flexible couriers" },
  C: { merchants: 12, daily: [50, 70], couriers: ["full1", "full2", "full3", "flex1", "flex2"], label: "SUSTAINABILITY: 12 merchants, 50–70/day, mixed couriers" },
}[MODEL];
const DAYS = ["2027-02-08", "2027-02-09", "2027-02-10", "2027-02-11", "2027-02-12", "2027-02-13", "2027-02-14"]; // Mon..Sun (CST, UTC-6)
const SCENARIO = ["normal", "merchant_delays", "capacity_shortage", "delivery_exceptions", "technology_interruption", "financial_exceptions", "peak_and_weekly_close"];
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const sql = async <T = Record<string, unknown>>(t: string, p: unknown[] = []) => (await admin.query(t, p)).rows as T[];
// Reproducibility: every random draw comes from a named stream seeded by (SEED, MODEL, name), so demand and scenario
// injections do not depend on how asynchronous events interleave or on database-generated identifiers.
type Rnd = () => number;
const stream = (name: string): Rnd => {
  let h = 0x811c9dc5 ^ SEED; for (const ch of `${MODEL}:${name}`) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  let st = h >>> 0;
  return () => { st = (st + 0x6d2b79f5) >>> 0; let t = st; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
};
const pick = <T>(r: Rnd, xs: T[]) => xs[Math.floor(r() * xs.length)]!;
const localToUtc = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00-06:00`);
let clock = new Date(0);
function setClock(t: Date) {
  if (t.getTime() <= clock.getTime()) return;                       // the simulation clock never moves backwards
  clock = t;
  writeFileSync(process.env.RG_CLOCK_FILE!, `@${t.toISOString().slice(0, 19).replace("T", " ")}\n`);
}
const as = (sub: string) => <T>(fn: (q: Q) => Promise<T>) => withUser({ sub, aal: "aal2" }, fn);
let seq = 0; const key = (p: string) => `${p}_${MODEL}_${String(++seq).padStart(6, "0")}`;
const sha = (c: string) => c.repeat(64);

// ---------------------------------------------------------------- synthetic network (fixtures: identities only)
const HQ = "10000000-0000-0000-0000-0000000000f0", TERRITORY = "20000000-0000-0000-0000-000000000001";
const U = { founder: "00000000-0000-0000-0000-0000000000f1", ops: "00000000-0000-0000-0000-0000000000f2", fin: "00000000-0000-0000-0000-0000000000f3" };
const CATEGORIES = ["florist", "bakery", "retailer", "print_shop", "office_supplies", "auto_parts"] as const;
type Cat = typeof CATEGORIES[number];
const ZONES: { zip: string; lat: number; lng: number }[] = [
  { zip: "78205", lat: 29.4252, lng: -98.4946 }, { zip: "78210", lat: 29.3980, lng: -98.4700 }, { zip: "78209", lat: 29.4880, lng: -98.4560 },
  { zip: "78212", lat: 29.4610, lng: -98.4950 }, { zip: "78201", lat: 29.4680, lng: -98.5310 }, { zip: "78207", lat: 29.4230, lng: -98.5260 },
  { zip: "78215", lat: 29.4400, lng: -98.4800 }, { zip: "78216", lat: 29.5300, lng: -98.4900 }, { zip: "78204", lat: 29.4050, lng: -98.5050 },
  { zip: "78202", lat: 29.4290, lng: -98.4620 }, { zip: "78203", lat: 29.4150, lng: -98.4600 }, { zip: "78208", lat: 29.4400, lng: -98.4590 },
];
const CAT_PROFILE: Record<Cat, { weight: number; grams: number; window: [string, string]; recurring?: number[] }> = {
  florist: { weight: 1.3, grams: 2500, window: ["10:00", "14:00"] }, bakery: { weight: 1.2, grams: 3000, window: ["09:00", "12:00"], recurring: [1, 2, 3, 4, 5, 6] },
  retailer: { weight: 1.0, grams: 2000, window: ["12:00", "17:00"] }, print_shop: { weight: 0.8, grams: 4000, window: ["11:00", "16:00"] },
  office_supplies: { weight: 0.9, grams: 6000, window: ["10:00", "15:00"], recurring: [1, 3, 5] }, auto_parts: { weight: 0.9, grams: 9000, window: ["09:00", "13:00"] },
};
interface Merchant { org: string; user: string; cat: Cat; zone: typeof ZONES[number] }
interface Courier { id: string; kind: string; hours: [string, string] }
const merchants: Merchant[] = []; const couriers: Courier[] = [];

async function fixtures() {
  for (let i = 0; i < CFG.merchants; i++) {
    const cat = CATEGORIES[i % CATEGORIES.length]!, n = String(i + 1).padStart(2, "0");
    const org = `30000000-0000-0000-0000-0000000000${n}`, user = `00000000-0000-0000-0000-0000000003${n}`;
    await sql("insert into auth.users values ($1, $2)", [user, `owner${n}@${cat.replace("_", "-")}.rehearsal.test`]);
    await sql("insert into public.organizations (id, name, kind, verification_status) values ($1, $2, 'merchant', 'verified')", [org, `Synthetic ${cat.replace("_", " ")} ${n}`]);
    await sql("insert into public.organization_memberships (organization_id, user_id, role) values ($1, $2, 'owner')", [org, user]);
    merchants.push({ org, user, cat, zone: ZONES[i % ZONES.length]! });
  }
  const HOURS: Record<string, [string, string]> = { founder: ["08:30", "17:30"], full1: ["08:00", "18:00"], full2: ["08:30", "18:30"], full3: ["09:00", "18:00"], flex1: ["09:00", "14:00"], flex2: ["12:00", "18:00"] };
  for (const [k, kind] of CFG.couriers.entries()) {
    if (kind === "founder") { couriers.push({ id: U.founder, kind, hours: HOURS.founder! }); continue; }
    const id = `00000000-0000-0000-0000-0000000004${String(k + 1).padStart(2, "0")}`; const z = ZONES[(k * 5) % ZONES.length]!;
    await sql("insert into auth.users values ($1, $2)", [id, `courier${k + 1}@rehearsal.test`]);
    await sql("insert into public.organization_memberships (organization_id, user_id, role) values ($1, $2, 'courier')", [HQ, id]);
    await sql(`insert into public.courier_profiles (user_id, organization_id, status, vehicle_type, capacity_parcels, max_weight_grams, service_radius_miles,
      home_lat, home_lng, document_status, insurance_status, verification_source, eligibility_expires_on)
      values ($1, $2, 'active', 'car', 12, 60000, 15, $3, $4, 'verified', 'verified', 'synthetic', '2028-01-01')`, [id, HQ, z.lat, z.lng]);
    couriers.push({ id, kind, hours: HOURS[kind]! });
  }
  // prerequisite: each courier consents to (synthetic) screening; without it payouts are held (labelled SIMULATED_*, never a real check)
  for (const c of couriers) {
    const [chk] = await as(c.id)((q) => q<{ id: string }>("select public.request_screening(true, 'consent-v1')::text id"));
    const r = new SimulatedScreeningProvider().result(chk!.id, { today: new Date(`${DAYS[0]}T12:00:00Z`) });
    await withService(null, (q) => q("select public.record_screening_result($1, $2, $3, $4)", [r.checkId, r.result, r.expiresOn, r.note]));
  }
  // the seed's own couriers are not part of this model's capacity
  await sql("delete from public.courier_availability");
  await sql("update public.courier_profiles set status = 'suspended' where user_id in ('00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000e2')");
}

// ---------------------------------------------------------------- event queue
type Ev = { t: number; n: number; label: string; run: () => Promise<void> };
let queue: Ev[] = []; let evN = 0;
const at = (t: Date, label: string, run: () => Promise<void>) => { queue.push({ t: t.getTime(), n: ++evN, label, run }); };
async function drain(until: Date) {
  for (;;) {
    queue.sort((a, b) => a.t - b.t || a.n - b.n);
    const e = queue[0]; if (!e || e.t > until.getTime()) return;
    queue.shift(); setClock(new Date(e.t));
    // the production loop's idle ticks heartbeat every few seconds between the busy ticks modelled here; none while it is down
    if (!day.workerPaused) await withService(null, (q) => q("select public.worker_heartbeat($1, 0, 0, 'rehearsal')", [`worker.rehearsal-${MODEL.toLowerCase()}`]));
    try { await e.run(); } catch (err) { day.errors.push(`${e.label}: ${(err as Error).message.slice(0, 160)}`); }
  }
}

// ---------------------------------------------------------------- per-day state
interface Day { date: string; scenario: string; requested: number; accepted: number; rejected: number; deferred: number; rescheduled: number;
  recurring: number; actions: Record<string, number>; errors: string[]; notes: string[]; routes: string[]; workerPaused: boolean; emptyMiles: number; close?: Record<string, unknown>; offlineUsed?: boolean }
let day: Day;
const act = (k: string, n = 1) => { day.actions[k] = (day.actions[k] ?? 0) + n; };
const orderOrg = new Map<string, string>(); const orderMerchant = new Map<string, Merchant>();
const carried = new Set<string>();       // orders carried into the next day (deferred or rescheduled)
const lateReady = new Set<string>();
let dayIndex = 0;

const orderSeq = new Map<string, string>();     // order id -> deterministic booking label (for per-order random streams)
let offlineDraw: Rnd = () => 1;
async function book(m: Merchant, d: string, ready: boolean, rnd: Rnd, label: string): Promise<string | null> {
  const p = CAT_PROFILE[m.cat]; const drop = pick(rnd, ZONES.filter((z) => z.zip !== m.zone.zip)); const ref = key(`${m.cat}-${d}`);
  const jitter = () => (rnd() - 0.5) * 0.02;
  const body = { pickup_address: `${ref} pickup, San Antonio, TX`, pickup_postal_code: m.zone.zip, pickup_lat: +(m.zone.lat + jitter() / 4).toFixed(5), pickup_lng: +(m.zone.lng + jitter() / 4).toFixed(5),
    dropoff_address: `${ref} dropoff, San Antonio, TX`, dropoff_postal_code: drop.zip, dropoff_lat: +(drop.lat + jitter()).toFixed(5), dropoff_lng: +(drop.lng + jitter()).toFixed(5),
    recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: p.grams, merchant_reference: ref,
    window_start: localToUtc(d, p.window[0]).toISOString(), window_end: localToUtc(d, p.window[1]).toISOString() };
  day.requested++;
  const [{ id }] = (await as(m.user)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [m.org, JSON.stringify(body), `idem-${ref}`]))) as [{ id: string }];
  orderOrg.set(id, m.org); orderMerchant.set(id, m); orderSeq.set(id, label);
  const quote = await withService(U.ops, (q) => quoteDraftOrder(q, id));
  if (!quote.economically_viable) { day.rejected++; await as(m.user)((q) => q("select public.transition_order($1, 'cancelled', 'price not viable for this distance')", [id])).catch(() => undefined); return null; }
  await as(m.user)((q) => q("select public.transition_order($1, 'confirmed')", [id]));
  day.accepted++;
  if (ready) await as(m.user)((q) => q("select public.transition_order($1, 'ready_for_pickup')", [id]));
  else lateReady.add(id);
  return ready ? id : null;
}

// recurring drafts generated by the worker's timer: ops quotes, the merchant confirms and marks ready
async function processRecurring(d: string) {
  const drafts = await sql<{ id: string; org: string }>(`select o.id::text, o.organization_id::text org from public.delivery_orders o
    join public.recurring_generation_log l on l.order_id = o.id where o.status = 'draft' and l.on_date = $1`, [d]);
  for (const { id, org } of drafts) {
    const m = merchants.find((x) => x.org === org)!; orderOrg.set(id, org); orderMerchant.set(id, m);
    day.requested++; day.recurring++;
    const quote = await withService(U.ops, (q) => quoteDraftOrder(q, id)); act("quote_recurring");
    if (!quote.economically_viable) { day.rejected++; continue; }
    await as(m.user)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [id]); await q("select public.transition_order($1, 'ready_for_pickup')", [id]); });
    day.accepted++;
  }
}

// ---------------------------------------------------------------- planning waves and route execution
const failPlan = new Map<string, "recipient_unavailable" | "incorrect_address">();
async function wave(label: string, opts: { routingOutage?: boolean; onCompletion?: boolean } = {}) {
  const routing = opts.routingOutage ? new OsrmRouting("http://osrm.down", { fetchImpl: (async () => { throw new Error("connection refused"); }) as typeof fetch }) : undefined;
  const plan = await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(clock.getTime() + 30 * 60000), routing ? { routing } : {}));
  act(opts.onCompletion ? "planning_run_on_completion" : "planning_run");
  if (opts.routingOutage) day.notes.push(`${label}: routing engine down → ${plan.created.length} route(s) planned APPROXIMATE with the outage disclosed`);
  for (const c of plan.created) {
    const res = await withService(U.ops, (q) => dispatchRoute(q, c.routeId, 3, 20));
    if (res.economics?.status !== "approved" || res.offers.length === 0) {
      await as(U.ops)((q) => q("select public.cancel_route_plan($1, 'not dispatchable now; replan next wave')", [c.routeId])).catch(() => undefined);
      day.notes.push(`${label}: route ${c.routeId.slice(0, 8)} ${res.offers.length === 0 ? "no eligible courier now" : res.economics?.status} → released`); act("replan_unaccepted"); continue;
    }
    let winner: string | null = null;
    for (const o of res.offers) {
      // Day 3: the first-ranked courier declines once (never penalized for it); the next offer is taken
      if (dayIndex === 2 && !winner && o === res.offers[0] && res.offers.length > 1) {
        await as(o.courier)((q) => q("select public.reject_offer($1, 'not this one today')", [o.offerId])); act("offer_rejected_by_courier"); continue;
      }
      try { await as(o.courier)((q) => q("select public.accept_offer($1)", [o.offerId])); winner = o.courier; break; } catch { /* taken or expired */ }
    }
    if (!winner) {
      await as(U.ops)((q) => q("select public.cancel_route_plan($1, 'no courier accepted; replan next wave')", [c.routeId])).catch(() => undefined);
      act("replan_unaccepted"); day.notes.push(`${label}: route ${c.routeId.slice(0, 8)} not accepted → released for the next wave`); continue;
    }
    day.routes.push(c.routeId);
    await scheduleRoute(c.routeId, winner);
  }
}

// Empty (unpaid repositioning) miles, estimated: home → first pickup, last drop-off → next first pickup, last drop-off → home.
// Same APPROXIMATE basis as the planner (haversine × 1.3 detour); never a road measurement.
const pos = new Map<string, { lat: number; lng: number }>();
const emptyByCourier = new Map<string, number>();
const approxMiles = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const R = 3958.8, r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h)) * 1.3;
};
async function home(courier: string) {
  const [h] = await sql<{ lat: number; lng: number }>("select home_lat::float8 lat, home_lng::float8 lng from public.courier_profiles where user_id = $1", [courier]);
  return h!;
}
async function scheduleRoute(routeId: string, courier: string) {
  const ends = await sql<{ kind: string; lat: number; lng: number }>(`select s.kind, case when s.kind = 'pickup' then o.pickup_lat else o.dropoff_lat end::float8 lat,
      case when s.kind = 'pickup' then o.pickup_lng else o.dropoff_lng end::float8 lng
    from public.route_stops s join public.delivery_orders o on o.id = s.order_id where s.route_id = $1 order by s.seq`, [routeId]);
  if (ends.length) {
    const from = pos.get(courier) ?? (await home(courier));
    const leg = approxMiles(from, ends[0]!); day.emptyMiles += leg; emptyByCourier.set(courier, (emptyByCourier.get(courier) ?? 0) + leg);
    pos.set(courier, ends[ends.length - 1]!);
  }
  const stops = await sql<{ order_id: string; kind: string; eta: Date | null; seq: number }>(
    "select order_id::text, kind, planned_eta eta, seq from public.route_stops where route_id = $1 order by seq", [routeId]);
  const [r] = await sql<{ planned_start: Date; est_minutes: number }>("select planned_start, est_minutes from public.routes where id = $1", [routeId]);
  const base = Math.max(r!.planned_start.getTime(), clock.getTime() + 5 * 60000);
  const step = (r!.est_minutes * 60000) / Math.max(1, stops.length);
  let prev = base;
  for (const s of stops) {
    const t = Math.max(prev + 60000, s.eta ? s.eta.getTime() : base + step * s.seq);
    prev = t;
    at(new Date(t), `${s.kind} ${s.order_id.slice(0, 8)}`, () => (s.kind === "pickup" ? pickup(courier, s.order_id) : dropoff(courier, s.order_id)));
  }
  // event-driven replanning: when a courier frees up during the operating day, operations plans again (route.completed)
  const free = new Date(prev + 5 * 60000);
  if (free < localToUtc(day.date, "16:30")) at(free, "replan on route completion", () => wave(`${free.toISOString().slice(11, 16)}Z on-completion`, { onCompletion: true }));
}

const offline = new Set<string>();   // Day 5: the courier's device is offline; events are captured and synced later
const offlineQueue: { courier: string; order: string; from: string; to: string; captured: Date }[] = [];
async function move(courier: string, order: string, from: string, to: string) {
  if (offline.has(courier)) { offlineQueue.push({ courier, order, from, to, captured: new Date(clock) }); return; }
  await as(courier)((q) => q("select public.transition_order($1, $2)", [order, to]));
}
async function pickup(courier: string, order: string) {
  if (lateReady.has(order)) {                                     // Day 2: merchant not ready; courier waits, then it is handed over
    lateReady.delete(order); setClock(new Date(clock.getTime() + 20 * 60000)); act("merchant_delay_wait");
    const m = orderMerchant.get(order)!;
    await as(m.user)((q) => q("select public.transition_order($1, 'ready_for_pickup')", [order])).catch(() => undefined);
  }
  if (offline.has(courier)) { await flushOffline(courier); offline.delete(courier); }
  await as(courier)(async (q) => {
    await q("select public.transition_order($1, 'arrived_pickup')", [order]);
    await q("select public.record_custody_event($1, 'pickup_scan', $2, null, null, '{}', null, null, now())", [order, key("pk")]);
    await q("select public.transition_order($1, 'picked_up')", [order]);
    await q("select public.transition_order($1, 'in_transit')", [order]);
  });
}
async function dropoff(courier: string, order: string) {
  const org = orderOrg.get(order)!;
  await as(courier)((q) => q("select public.transition_order($1, 'arrived_dropoff')", [order]));
  const failure = failPlan.get(order);
  if (failure) {
    failPlan.delete(order);
    await as(courier)(async (q) => {
      await q("select public.record_custody_event($1, 'failed_attempt_photo', $2, $3, $4, '{}', 29.47, -98.47, now())", [order, key("fa"), sha("f"), `evidence/${org}/${order}/attempt.jpg`]);
      await q("select public.report_delivery_failure($1, $2, 'synthetic rehearsal failure at the door')", [order, failure]);
    });
    act("delivery_exception");
    at(new Date(clock.getTime() + 25 * 60000), `recover ${order.slice(0, 8)}`, () => recoverFailure(courier, order, failure));
    return;
  }
  if (dayIndex === 4 && !day.offlineUsed && offlineDraw() < 0.5) {
    day.offlineUsed = true;   // Day 5: one courier loses signal mid-route
offline.add(courier); day.notes.push(`courier ${courier.slice(-4)} offline from ${clock.toISOString().slice(11, 16)}Z`);
  }
  if (offline.has(courier)) {
    offlineQueue.push({ courier, order, from: "arrived_dropoff", to: "delivered", captured: new Date(clock) });
    await as(courier)((q) => q("select public.record_custody_event($1, 'delivery_photo', $2, $3, $4, '{}', null, null, now())", [order, key("dl"), sha("d"), `evidence/${org}/${order}/delivery.jpg`]));
    at(new Date(clock.getTime() + 40 * 60000), `sync ${courier.slice(-4)}`, async () => { await flushOffline(courier); offline.delete(courier); });
    return;
  }
  await as(courier)(async (q) => {
    await q("select public.record_custody_event($1, 'delivery_photo', $2, $3, $4, '{}', null, null, now())", [order, key("dl"), sha("d"), `evidence/${org}/${order}/delivery.jpg`]);
    await q("select public.transition_order($1, 'delivered')", [order]);
  });
}
async function flushOffline(courier: string) {
  const mine = offlineQueue.filter((x) => x.courier === courier);
  for (const e of mine) {
    const r = (await as(courier)((q) => q<{ r: string }>("select public.apply_offline_transition($1, $2, $3, $4, $5) r", [e.order, e.from, e.to, key("off").replace(/[^A-Za-z0-9_-]/g, "_"), e.captured.toISOString()])))[0]!.r;
    day.notes.push(`offline sync ${e.order.slice(0, 8)} ${e.from}→${e.to}: ${r}`);
    // a deliberate replay of the same captured event (device retry) must be a duplicate, never a second effect
    offlineQueue.splice(offlineQueue.indexOf(e), 1);
  }
}
async function recoverFailure(courier: string, order: string, kind: string) {
  await as(courier)((q) => q("select public.record_custody_event($1, 'return_handoff', $2, null, null, '{\"received_by\":\"merchant counter\"}', null, null, now())", [order, key("rh")]));
  if (kind === "incorrect_address") {
    // merchant supplies the corrected address; ops re-plans it (redelivery, billed to the merchant per D-020)
    const z = pick(stream(`address:${orderSeq.get(order) ?? order}`), ZONES);
    await as(U.ops)((q) => q("select public.recover_failed_order($1, 'address_correction', 'merchant corrected the address', $2, $3)",
      [order, JSON.stringify({ dropoff_address: `corrected ${order.slice(0, 6)}, San Antonio, TX`, dropoff_postal_code: z.zip, dropoff_lat: z.lat, dropoff_lng: z.lng }), key("rec")]));
    const [a] = await as(U.ops)((q) => q<{ id: string }>("select public.assess_return($1, 'redelivery', 'merchant_wrong_address', 'wrong house number on the label', $2)::text id", [order, key("as")]));
    await as(U.fin)((q) => q("select public.bill_return_assessment($1)", [a!.id]));
    act("recovery"); act("return_billing");
  } else {
    await as(U.ops)((q) => q("select public.recover_failed_order($1, 'return', 'recipient unavailable after two attempts', '{}', $2)", [order, key("rec")]));
    await as(courier)((q) => q("select public.transition_order($1, 'returned')", [order]));
    await as(U.ops)((q) => q("select public.assess_return($1, 'return', 'recipient_unavailable', 'no answer, two calls', $2)", [order, key("as")]));
    act("recovery"); act("return_assessment");
  }
}

// ---------------------------------------------------------------- worker, payments, close
// The production loop (runWorker) ticks back to back while a batch was busy and idles otherwise; the rehearsal does the same
async function workerTick(evaluate = false) {
  if (day.workerPaused) return;
  for (let i = 0, ev = evaluate; i < 500; i++, ev = false) {
    const r = await tick(`worker.rehearsal-${MODEL.toLowerCase()}`, { evaluate: ev });
    if (r.done + r.failed === 0) break;
  }
}
const intents: { id: string; org: string; amount: number; day: number; captured: boolean }[] = [];
async function billMerchants(d: string) {
  // each merchant's charges for the day become one payment intent (simulated processor), paid by callbacks the next morning
  const rows = await sql<{ org: string; cents: string }>(`select l.organization_id::text org, sum(l.amount_cents)::text cents from public.journal_lines l
    join public.journal_entries e on e.id = l.entry_id where l.account_code = '1100' and e.kind in ('revenue_recognition','adjustment','credit')
     and (e.posted_at at time zone 'America/Chicago')::date = $1 and l.amount_cents > 0 group by 1`, [d]);
  for (const r of rows) {
    const [{ id }] = (await withService(null, (q) => q<{ id: string }>("select public.create_payment_intent($1, null, $2, $3)::text id", [r.org, Number(r.cents), key("pi")]))) as [{ id: string }];
    intents.push({ id, org: r.org, amount: Number(r.cents), day: dayIndex, captured: false });
  }
}
const callback = (b: Record<string, unknown>) => withService(null, (q) => q<{ r: { status: string; state?: string } }>("select public.receive_provider_event($1) r", [JSON.stringify(b)]))
  .then((x) => x[0]!.r);
async function collectPayments() {
  const due = intents.filter((i) => !i.captured && i.day < dayIndex);
  for (const [k, i] of due.entries()) {
    if (dayIndex === 5 && k === 0) { day.notes.push(`delayed payment: intent ${i.id.slice(0, 8)} left authorized-only (provider delay)`);
      await callback({ id: `auth_${i.id}`, type: "payment.authorized", intent_id: i.id, to: "AUTHORIZED", amount_cents: i.amount }); continue; }
    if (dayIndex === 5 && k === 1) {                               // out of order: capture before authorization, then duplicates
      const c1 = await callback({ id: `cap_${i.id}`, type: "payment.captured", intent_id: i.id, to: "CAPTURED", amount_cents: i.amount });
      await callback({ id: `auth_${i.id}`, type: "payment.authorized", intent_id: i.id, to: "AUTHORIZED", amount_cents: i.amount });
      const c2 = await callback({ id: `cap_${i.id}`, type: "payment.captured", intent_id: i.id, to: "CAPTURED", amount_cents: i.amount });
      day.notes.push(`callbacks out of order then duplicated: first ${c1.status}, replay ${c2.status}`); i.captured = true; continue;
    }
    await callback({ id: `auth_${i.id}`, type: "payment.authorized", intent_id: i.id, to: "AUTHORIZED", amount_cents: i.amount });
    await callback({ id: `cap_${i.id}`, type: "payment.captured", intent_id: i.id, to: "CAPTURED", amount_cents: i.amount });
    i.captured = true;
  }
  if (dayIndex === 6) {                                            // the delayed capture finally arrives
    for (const i of intents.filter((x) => !x.captured && x.day < 5)) {
      const r = await callback({ id: `cap_${i.id}`, type: "payment.captured", intent_id: i.id, to: "CAPTURED", amount_cents: i.amount });
      day.notes.push(`delayed capture arrived: ${r.status} ${r.state}`); i.captured = true;
    }
  }
}
async function financialExceptions() {
  const done = intents.filter((i) => i.captured);
  if (done.length >= 2) {
    const r = done[0]!, d = done[1]!;
    await callback({ id: `ref_${r.id}`, type: "refund.succeeded", intent_id: r.id, to: "PARTIALLY_REFUNDED", amount_cents: Math.min(500, r.amount - 1) });
    await callback({ id: `ref_${r.id}`, type: "refund.succeeded", intent_id: r.id, to: "PARTIALLY_REFUNDED", amount_cents: Math.min(500, r.amount - 1) });  // duplicate
    await callback({ id: `dsp_${d.id}`, type: "dispute.opened", intent_id: d.id, to: "DISPUTED" });
    act("refund_decision"); act("dispute_case");
    day.notes.push(`refund ${Math.min(500, r.amount - 1)}¢ (sent twice, applied once); dispute opened on ${d.id.slice(0, 8)}`);
  }
}

// RUNBOOKS §Settlement (daily): finance settles delivered and returned orders (here at midday and at close), then runs the
// day's settlement batch. Day 6: one delivered order is missed and must be recovered from the intervention queue.
let missedSettlement: string | null = null;
async function settleDelivered() {
  const settle = await sql<{ id: string; status: string }>("select id::text, status from public.delivery_orders where status in ('delivered','returned') and id = any($1::uuid[])", [[...orderOrg.keys()]]);
  for (const o of settle) {
    if (o.id === missedSettlement) continue;
    if (dayIndex === 5 && !missedSettlement && o.status === "delivered") { missedSettlement = o.id; day.notes.push(`settlement missed for ${o.id.slice(0, 8)} (recovered from the queue)`); continue; }
    await as(U.fin)((q) => q(o.status === "returned" ? "select public.settle_returned_order($1)" : "select public.settle_order($1)", [o.id])).catch((e: Error) => day.errors.push(`settle ${o.id.slice(0, 8)}: ${e.message.slice(0, 100)}`));
  }
  act("settlement_review");
}
async function closeDay(d: string) {
  await workerTick(true);
  await settleDelivered();
  await as(U.fin)((q) => q("select public.run_settlement_batch($1, $1)", [d])).catch((e: Error) => day.errors.push(`settlement batch: ${e.message.slice(0, 120)}`));
  await billMerchants(d);
  // orders not run today: merchants reschedule to tomorrow (carried forward, never silently dropped)
  const left = await sql<{ id: string; status: string; version: number; route_id: string | null }>(
    "select id::text, status, version, route_id::text from public.delivery_orders where status in ('ready_for_pickup','confirmed','planned') and id = any($1::uuid[])", [[...orderOrg.keys()]]);
  const next = DAYS[dayIndex + 1];
  for (const o of left) {
    if (!next) break;
    if (o.route_id) await as(U.ops)((q) => q("select public.cancel_route_plan($1, 'not run today; rescheduled')", [o.route_id])).catch(() => undefined);
    const fresh = (await sql<{ version: number }>("select version from public.delivery_orders where id = $1", [o.id]))[0]!;
    const m = orderMerchant.get(o.id)!; const p = CAT_PROFILE[m.cat];
    await as(m.user)((q) => q("select public.amend_order($1, $2, $3, 'rescheduled to the next operating day')", [o.id, fresh.version,
      JSON.stringify({ window_start: localToUtc(next, p.window[0]).toISOString(), window_end: localToUtc(next, p.window[1]).toISOString() })]))
      .then(() => { day.deferred++; carried.add(o.id); }).catch((e: Error) => day.errors.push(`reschedule ${o.id.slice(0, 8)}: ${e.message.slice(0, 100)}`));
  }
  await as(U.founder)((q) => q("select public.detect_late_deliveries()")).catch(() => undefined);
  const [cl] = await as(U.ops)((q) => q<{ m: Record<string, unknown> }>("select public.close_operating_day($1) m", [d])); act("daily_close");
  day.close = cl!.m;
  if (!cl!.m.reconciled) day.notes.push(`daily close NOT reconciled: ${JSON.stringify(cl!.m)}`);
  await workerTick(true);
}

// ---------------------------------------------------------------- the founder works the intervention queue
async function workQueue() {
  await as(U.founder)((q) => q("select public.refresh_interventions()"));
  const items = await sql<{ id: string; source: string; entity_id: string; severity: string; status: string }>(
    "select id::text, source, entity_id, severity, status from public.interventions where status in ('open','escalated') order by opened_at");
  for (const i of items) {
    if (i.source === "continuity" || i.source === "route_economics") continue;          // standing items: acknowledged once, not "worked"
    if (i.source === "settlement") { await as(U.fin)((q) => q("select public.settle_order($1)", [i.entity_id])).then(() => act("recovery")).catch(() => undefined); }
    if (i.source === "sync_conflict") { await as(U.ops)((q) => q("select public.review_sync_conflicts($1, 'custody confirmed with the courier')", [i.entity_id])).then(() => act("recovery")); }
    if (i.source === "provider" && i.severity === "high") act("provider_case");
    // counted once per item: only an acknowledgement that changes the item's state is founder work
    await as(U.founder)((q) => q("select public.acknowledge_intervention($1, 'working it')", [i.id])).then(() => act(i.status === "escalated" ? "intervention_escalated_again" : "intervention_worked")).catch(() => undefined);
  }
  await as(U.founder)((q) => q("select public.refresh_interventions()"));
}

// ---------------------------------------------------------------- verification and metrics
async function verifyDay(d: string) {
  const ids = [...orderOrg.keys()];
  const bad = (name: string, n: number) => ({ name, ok: n === 0, failures: n });
  const checks = [];
  // orders reconcile: every requested order sits in exactly one known state
  const st = await sql<{ status: string; n: number }>("select status, count(*)::int n from public.delivery_orders where id = any($1::uuid[]) group by 1", [ids]);
  const known = new Set(["draft", "closed", "settled", "settlement_pending", "delivered", "returned", "cancelled", "ready_for_pickup", "confirmed", "planned", "assigned", "failed", "return_required", "in_transit", "picked_up", "arrived_pickup", "arrived_dropoff"]);
  const unknown = st.filter((s) => !known.has(s.status));
  checks.push({ ...bad("orders_reconcile", unknown.reduce((a, s) => a + s.n, 0) + (st.reduce((a, s) => a + s.n, 0) === ids.length ? 0 : 1)), detail: Object.fromEntries(st.map((s) => [s.status, s.n])) });
  // capacity: no reservation for a cancelled route, no courier double-booked (exclusion constraint), none open past its route's completion
  const cap = await sql<{ n: number }>(`select count(*)::int n from public.capacity_reservations c join public.routes r on r.id = c.route_id
     where r.status = 'cancelled' or (r.status = 'completed' and upper(c.during) > now() + interval '1 minute')`);
  checks.push(bad("capacity_reservations_reconcile", cap[0]!.n));
  // custody: every delivered order has a pickup and a proof; every returned order has a hand-back
  const cus = await sql<{ delivered_without_proof: number; returned_without_handback: number }>(`select
      count(*) filter (where exists (select 1 from public.order_events e where e.order_id = o.id and e.to_status = 'delivered') and not (
        exists (select 1 from public.custody_events c where c.order_id = o.id and c.kind = 'pickup_scan') and
        exists (select 1 from public.custody_events c where c.order_id = o.id and c.kind = 'delivery_photo')))::int delivered_without_proof,
      count(*) filter (where exists (select 1 from public.order_events e where e.order_id = o.id and e.to_status = 'returned')
        and not exists (select 1 from public.custody_events c where c.order_id = o.id and c.kind = 'return_handoff'))::int returned_without_handback
    from public.delivery_orders o where o.id = any($1::uuid[])`, [ids]);
  checks.push({ ...bad("custody_reconcile", cus[0]!.delivered_without_proof + cus[0]!.returned_without_handback), detail: cus[0] });
  const unb = await sql<{ n: number }>("select count(*)::int n from (select entry_id from public.journal_lines group by entry_id having sum(amount_cents) <> 0) x");
  checks.push(bad("journal_balanced", unb[0]!.n));
  const tb = await sql<{ s: string }>("select coalesce(sum(amount_cents), 0)::text s from public.journal_lines");
  checks.push(bad("trial_balance_zero", Number(tb[0]!.s) === 0 ? 0 : 1));
  // duplicate financial effects: one revenue entry per order, one effect per provider event, one accrual per (route, courier)
  const dup = await sql<{ n: number }>(`select (select count(*) from (select order_id from public.journal_entries where kind = 'revenue_recognition' and order_id is not null
       group by order_id having count(*) > 1) a) + (select count(*) from (select provider_event_id from public.payment_state_events group by intent_id, provider_event_id having count(*) > 1) b)
       + (select count(*) from (select provider, provider_event_id from public.provider_event_inbox group by 1, 2 having count(*) > 1) c) n`);
  checks.push(bad("duplicate_financial_effects", Number(dup[0]!.n)));
  // due outbox jobs: processed, or dead and visible as an intervention (escalated, never silent)
  const due = await sql<{ pending: number; dead_unqueued: number }>(`select
      (select count(*) from app_private.outbox where status in ('pending','processing') and next_attempt_at <= now() - interval '5 minutes')::int pending,
      (select count(*) from app_private.outbox o where o.status = 'dead' and not exists (select 1 from public.interventions i where i.source = 'dead_letter' and i.entity_id = o.id::text))::int dead_unqueued`);
  const dueTopics = await sql<{ topic: string; n: number }>("select topic, count(*)::int n from app_private.outbox where status in ('pending','processing') and next_attempt_at <= now() - interval '5 minutes' group by 1");
  checks.push({ ...bad("due_jobs_processed_or_escalated", due[0]!.pending + due[0]!.dead_unqueued), detail: { ...due[0], due_topics: dueTopics } });
  // future jobs stay scheduled: tomorrow's recurring orders exist (where a schedule applies) and future-dated events are kept
  const next = DAYS[dayIndex + 1];
  if (next) {
    const dow = new Date(`${next}T12:00:00-06:00`).getUTCDay();
    const need = await sql<{ n: number }>("select count(*)::int n from public.recurring_schedules where active and $1 = any(days_of_week)", [dow]);
    const have = await sql<{ n: number }>("select count(*)::int n from public.recurring_generation_log where on_date = $1", [next]);
    checks.push({ name: "future_jobs_scheduled", ok: have[0]!.n >= need[0]!.n, failures: Math.max(0, need[0]!.n - have[0]!.n), detail: { schedules_due_tomorrow: need[0]!.n, generated: have[0]!.n } });
  }
  // outstanding cases carry forward: yesterday's unresolved cases are still open or have a resolution record
  const lost = await sql<{ n: number }>(`select count(*)::int n from public.exceptions e where e.status in ('resolved','closed') and e.resolved_at is null`).catch(() => [{ n: 0 }]);
  checks.push(bad("cases_carry_forward", lost[0]!.n));
  checks.push(bad("rescheduled_orders_carried", [...carried].length === 0 ? 0 :
    (await sql<{ n: number }>("select count(*)::int n from public.delivery_orders where id = any($1::uuid[]) and status = 'cancelled'", [[...carried]]))[0]!.n));
  return checks;
}

async function metrics(d: string) {
  const ids = [...orderOrg.keys()];
  const local = "(x at time zone 'America/Chicago')::date";
  const delivered = await sql<{ n: number; ontime: number }>(`select count(*)::int n, count(*) filter (where c.at <= o.window_end)::int ontime
    from public.delivery_orders o join lateral (select max(created_at) at from public.order_events e where e.order_id = o.id and e.to_status = 'delivered') c on true
    where o.id = any($1::uuid[]) and ${local.replace("x", "c.at")} = $2`, [ids, d]).catch(() => [{ n: 0, ontime: 0 }]);
  const failed = await sql<{ n: number }>(`select count(distinct e.order_id)::int n from public.order_events e where e.to_status = 'failed' and e.order_id = any($1::uuid[]) and ${local.replace("x", "e.created_at")} = $2`, [ids, d]);
  const returned = await sql<{ n: number }>(`select count(distinct e.order_id)::int n from public.order_events e where e.to_status = 'returned' and e.order_id = any($1::uuid[]) and ${local.replace("x", "e.created_at")} = $2`, [ids, d]);
  const routes = await sql<{ n: number; miles: string; minutes: string; pay: string; deadhead: string }>(`select count(*)::int n, coalesce(sum(total_miles),0)::text miles,
    coalesce(sum(est_minutes),0)::text minutes, coalesce(sum(courier_pay_cents),0)::text pay,
    coalesce(sum(coalesce((plan->'economics'->>'deadhead_miles')::numeric, (plan->>'deadhead_miles')::numeric, 0)),0)::text deadhead
    from public.routes where id = any($1::uuid[]) and status in ('assigned','in_progress','completed')`, [day.routes]);
  const ledger = await sql<{ account_code: string; cents: string }>(`select l.account_code, sum(l.amount_cents)::text cents from public.journal_lines l
    join public.journal_entries e on e.id = l.entry_id where ${local.replace("x", "e.posted_at")} = $1 group by 1`, [d]);
  const L = (c: string) => Number(ledger.find((x) => x.account_code === c)?.cents ?? 0);
  const bal = await sql<{ account_code: string; cents: string }>("select account_code, sum(amount_cents)::text cents from public.journal_lines group by 1");
  const B = (c: string) => Number(bal.find((x) => x.account_code === c)?.cents ?? 0);
  const fixed = await sql<{ c: string }>("select coalesce(sum(monthly_cents), 0)::text c from public.fixed_costs where active");
  const outbox = await sql<{ done: number; dead: number }>(`select count(*) filter (where status = 'done')::int done, count(*) filter (where status = 'dead')::int dead
     from app_private.outbox where ${local.replace("x", "created_at")} = $1`, [d]);
  const iv = await sql<{ opened: number; resolved: number; open: number }>(`select count(*) filter (where ${local.replace("x", "opened_at")} = $1)::int opened,
     count(*) filter (where status = 'resolved' and ${local.replace("x", "resolved_at")} = $1)::int resolved, count(*) filter (where status <> 'resolved')::int open from public.interventions`, [d]);
  const ivBySource = await sql<{ source: string; n: number }>(`select source, count(*)::int n from public.interventions where ${local.replace("x", "opened_at")} = $1 group by 1 order by 2 desc`, [d]);
  const ivTitles = await sql<{ title: string; n: number }>(`select source || ': ' || summary title, count(*)::int n from public.interventions where ${local.replace("x", "opened_at")} = $1 group by 1 order by 2 desc limit 12`, [d]);
  const unresolved = await sql<{ ex: number; disputes: number; holds: number }>(`select (select count(*) from public.exceptions where status in ('open','acknowledged'))::int ex,
     (select count(*) from public.payment_intents where status = 'DISPUTED')::int disputes, (select count(*) from public.return_assessments where status = 'open')::int holds`);
  const revenue = -L("4000") - L("4100"); const courierComp = L("5000"); const variable = L("5100") + L("5200");
  const fixedAlloc = Math.round(Number(fixed[0]!.c) / 28);
  // close the day's repositioning: every courier that drove returns home
  for (const [c, p] of pos) { const leg = approxMiles(p, await home(c)); day.emptyMiles += leg; emptyByCourier.set(c, (emptyByCourier.get(c) ?? 0) + leg); }
  pos.clear();
  const miles = Number(routes[0]!.miles), deadhead = day.emptyMiles;
  const engagedH = Number(routes[0]!.minutes) / 60;
  const founderPay = await sql<{ c: string }>(`select coalesce(-sum(l.amount_cents),0)::text c from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
     where l.account_code = '2000' and l.amount_cents < 0 and l.courier_user_id = $1 and ${local.replace("x", "e.posted_at")} = $2`, [U.founder, d]);
  const MINUTES: Record<string, number> = { planning_run: 5, quote_recurring: 1, delivery_exception: 10, recovery: 8, return_billing: 5, return_assessment: 5,
    settlement_review: 15, daily_close: 15, intervention_worked: 5, refund_decision: 10, dispute_case: 25, provider_case: 10, merchant_delay_wait: 0, offer_rejected_by_courier: 2, planning_run_on_completion: 2, replan_unaccepted: 1, requote_carried: 1, intervention_escalated_again: 2, payout_approval: 3, weekly_reconciliation: 30 };
  const workloadMin = Object.entries(day.actions).reduce((a, [k, n]) => a + (MINUTES[k] ?? 5) * n, 0);
  // the founder's own driving time: est. minutes of the routes the founder drove today (0 when the founder does not drive)
  const founderRouteMin = Number((await sql<{ m: string }>("select coalesce(sum(est_minutes),0)::text m from public.routes where id = any($1::uuid[]) and courier_user_id = $2 and status in ('assigned','in_progress','completed')", [day.routes, U.founder]))[0]!.m);
  const VEHICLE_CENTS_PER_MILE = 30;                                 // documented assumption (fuel + maintenance), not a policy value
  const opProfit = revenue - courierComp - variable - fixedAlloc;
  const founderDriving = CFG.couriers.includes("founder");
  return {
    requested: day.requested, recurring: day.recurring, accepted: day.accepted, rejected: day.rejected, deferred: day.deferred, completed: delivered[0]!.n,
    on_time_pct: delivered[0]!.n ? +(100 * delivered[0]!.ontime / delivered[0]!.n).toFixed(1) : null, failed: failed[0]!.n,
    return_rate_pct: delivered[0]!.n + returned[0]!.n ? +(100 * returned[0]!.n / (delivered[0]!.n + returned[0]!.n)).toFixed(1) : 0,
    routes: routes[0]!.n, engaged_hours: +engagedH.toFixed(2), deliveries_per_engaged_hour: engagedH ? +(delivered[0]!.n / engagedH).toFixed(2) : null,
    loaded_miles_estimated: +miles.toFixed(1), empty_miles_estimated: +deadhead.toFixed(1), empty_miles_pct: miles + deadhead ? +(100 * deadhead / (miles + deadhead)).toFixed(1) : null,
    route_compensation_cents: Number(routes[0]!.pay), courier_gross_cents: courierComp,
    courier_net_est_cents: courierComp - Math.round((miles + deadhead) * VEHICLE_CENTS_PER_MILE),
    revenue_cents: revenue, variable_expense_cents: variable, platform_contribution_cents: revenue - courierComp - variable,
    fixed_allocation_cents: fixedAlloc, operating_profit_cents: opProfit,
    cash_collected_cents: L("1000"), captured_processor_cents: L("1200") > 0 ? L("1200") : 0, receivables_cents: B("1100"),
    founder_earnings_cents: opProfit + (founderDriving ? Number(founderPay[0]!.c) : 0), founder_driving_pay_cents: Number(founderPay[0]!.c),
    founder_workload_minutes_modelled: workloadMin + founderRouteMin,
    manual_actions: day.actions, interventions_opened: iv[0]!.opened, interventions_by_source: Object.fromEntries(ivBySource.map((x) => [x.source, x.n])), interventions_by_title: Object.fromEntries(ivTitles.map((x) => [x.title, x.n])), interventions_resolved: iv[0]!.resolved,
    automation_success_pct: outbox[0]!.done + outbox[0]!.dead ? +(100 * outbox[0]!.done / (outbox[0]!.done + outbox[0]!.dead)).toFixed(1) : null,
    recovery_success: day.actions.recovery ?? 0, outstanding: { open_interventions: iv[0]!.open, open_exceptions: unresolved[0]!.ex, disputes: unresolved[0]!.disputes, return_holds: unresolved[0]!.holds },
  };
}

// ---------------------------------------------------------------- the week
async function main() {
  setClock(localToUtc("2027-02-07", "09:00"));
  await fixtures();
  // recurring schedules (merchant RPC): bakeries daily except Sunday, office suppliers Mon/Wed/Fri
  for (const m of merchants) {
    const p = CAT_PROFILE[m.cat]; if (!p.recurring) continue;
    const z = ZONES[(merchants.indexOf(m) + 3) % ZONES.length]!;
    await as(m.user)((q) => q("select public.upsert_recurring_schedule(null, $1, $2, $3, $4, $5, $6, '2027-02-08', '2027-03-31', true)", [m.org, `${m.cat} standing order`,
      JSON.stringify({ pickup_address: `${m.cat} counter, San Antonio, TX`, pickup_postal_code: m.zone.zip, pickup_lat: m.zone.lat, pickup_lng: m.zone.lng,
        dropoff_address: "standing customer, San Antonio, TX", dropoff_postal_code: z.zip, dropoff_lat: z.lat, dropoff_lng: z.lng, recipient_name: "Standing Recipient",
        recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: p.grams }), p.recurring, p.window[0], p.window[1]]));
  }
  const report: Record<string, unknown>[] = [];
  for (dayIndex = 0; dayIndex < 7; dayIndex++) {
    const d = DAYS[dayIndex]!;
    day = { date: d, scenario: SCENARIO[dayIndex]!, requested: 0, accepted: 0, rejected: 0, deferred: 0, rescheduled: 0, recurring: 0, actions: {}, errors: [], notes: [], routes: [], workerPaused: false, emptyMiles: 0 };
    queue = [];
    // the worker runs around the clock: overnight ticks (timers, alerts, interventions) before the operating day starts
    if (dayIndex > 0) for (const h of ["00:05", "02:05", "04:05"]) { setClock(localToUtc(d, h)); await workerTick(true); }
    setClock(localToUtc(d, "06:00"));
    await tick(`worker.rehearsal-${MODEL.toLowerCase()}`, { evaluate: true });                     // timers: recurring generation for today
    await processRecurring(d);
    // yesterday's rescheduled orders came back as drafts (a new window needs a new quote): ops re-quotes, the merchant confirms
    for (const id of [...carried]) {
      const s = (await sql<{ status: string }>("select status from public.delivery_orders where id = $1", [id]))[0]?.status;
      if (s === "draft") {
        const m = orderMerchant.get(id)!; const quote = await withService(U.ops, (q) => quoteDraftOrder(q, id)); act("requote_carried");
        if (quote.economically_viable) await as(m.user)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [id]); await q("select public.transition_order($1, 'ready_for_pickup')", [id]); });
        day.notes.push(`carried ${id.slice(0, 8)} re-quoted and readied`);
      }
      carried.delete(id);
    }
    // courier availability: Day 3 one courier is absent all day
    for (const [k, c] of couriers.entries()) {
      if (dayIndex === 2 && k === couriers.length - 1 && couriers.length > 1) { day.notes.push(`courier ${c.kind} absent`); continue; }
      const end = dayIndex === 2 && couriers.length === 1 ? "13:00" : c.hours[1];      // lean model: the founder has a half day
      await as(c.id)((q) => q("select public.set_my_availability($1, $2)", [localToUtc(d, c.hours[0]).toISOString(), localToUtc(d, end).toISOString()]));
    }
    // demand: seeded, persistent across days; Sunday (Day 7) is the Valentine's peak
    const [lo, hi] = CFG.daily; const peak = dayIndex === 6 ? 1.3 : 1;
    const rnd = stream(`demand:${d}`); offlineDraw = stream(`offline:${d}`);
    const target = Math.round((lo + rnd() * (hi - lo)) * peak) - day.recurring;
    const weights = merchants.map((m) => CAT_PROFILE[m.cat].weight * (dayIndex === 6 && m.cat === "florist" ? 2.5 : 1));
    const total = weights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < Math.max(0, target); i++) {
      let r = rnd() * total, m = merchants[0]!; for (const [k, w] of weights.entries()) { r -= w; if (r <= 0) { m = merchants[k]!; break; } }
      const t = localToUtc(d, `${String(7 + Math.floor(rnd() * 5)).padStart(2, "0")}:${String(Math.floor(rnd() * 60)).padStart(2, "0")}`);
      const late = dayIndex === 1 && rnd() < 0.25;
      const label = `${d}:${i}`; const br = stream(`book:${label}`);
      const fail = dayIndex === 3 && br() < 0.3 ? (br() < 0.5 ? "recipient_unavailable" : "incorrect_address") : null;
      at(t, `book ${m.cat}`, async () => { const id = await book(m, d, !late, br, label); if (id && fail) failPlan.set(id, fail); });
    }
    at(localToUtc(d, "13:15"), "midday settlement", () => settleDelivered());
    for (const w of ["08:30", "09:30", "10:30", "11:30", "12:30", "13:30", "14:30", "15:30"]) at(localToUtc(d, w), `wave ${w}`, () => wave(w, { routingOutage: dayIndex === 4 && w === "10:30" }));
    for (let h = 7; h <= 19; h++) for (const mm of ["05", "20", "35", "50"])
      at(localToUtc(d, `${String(h).padStart(2, "0")}:${mm}`), `tick ${h}:${mm}`, () => workerTick(mm === "05"));
    if (dayIndex === 4) {                                                             // Day 5: the worker stops 10:00–13:00
      at(localToUtc(d, "10:00"), "worker down", async () => { day.workerPaused = true; day.notes.push("worker stopped 10:00"); });
      at(localToUtc(d, "11:00"), "founder opens HQ", async () => { const r = await as(U.founder)((q) => q<{ r: { opened: number } }>("select public.refresh_interventions() r")); day.notes.push(`11:00 HQ refresh while the worker is down: ${r[0]!.r.opened} item(s) opened`); act("intervention_worked"); });
      at(localToUtc(d, "13:00"), "worker restarted", async () => { day.workerPaused = false; await workerTick(true); day.notes.push("worker restarted 13:00; backlog drained"); });
    }
    if (dayIndex === 5) at(localToUtc(d, "09:15"), "financial exceptions", financialExceptions);
    at(localToUtc(d, "08:00"), "collect payments", collectPayments);
    at(localToUtc(d, "17:45"), "founder works the queue", workQueue);
    await drain(localToUtc(d, "19:00"));
    setClock(localToUtc(d, "19:00"));
    // unfinished route events (should be none): run them so custody is never left half-done
    await drain(localToUtc(d, "23:00"));
    if (dayIndex === 6) {
      // weekly close: dispute decided (won), reconciliation of captured intents to cash, settlement batch, founder briefing
      for (const i of intents) {
        const s = (await sql<{ status: string; captured_cents: number; refunded_cents: number }>("select status, captured_cents, refunded_cents from public.payment_intents where id = $1", [i.id]))[0]!;
        if (s.status === "DISPUTED") { await callback({ id: `dw_${i.id}`, type: "dispute.won", intent_id: i.id, to: "CAPTURED" }); act("dispute_case"); }
      }
      for (const i of intents) {
        const s = (await sql<{ status: string; captured_cents: number; refunded_cents: number }>("select status, captured_cents, refunded_cents from public.payment_intents where id = $1", [i.id]))[0]!;
        if (["CAPTURED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(s.status)) await as(U.fin)((q) => q("select public.reconcile_payment_intent($1, $2)", [i.id, JSON.stringify(s)]));
      }
      act("weekly_reconciliation");
    }
    await closeDay(d);
    if (dayIndex === 6) {
      // weekly payouts: finance approves each eligible instruction; the (simulated) provider submits and settles it by callback
      const sim = new SimulatedPaymentProvider();
      const due = await sql<{ id: string }>("select id::text from public.payout_instructions where status = 'ELIGIBLE' order by created_at");
      for (const p of due) {
        await as(U.fin)((q) => q("select public.approve_payout($1)", [p.id]));
        for (const e of [sim.submitPayout(p.id), sim.settlePayout(p.id)]) await callback({ id: e.id, type: e.type, payout_id: e.payoutId, to: e.to, provider_ref: e.providerRef });
        act("payout_approval");
      }
      day.notes.push(`weekly payouts: ${due.length} approved and settled through simulated provider callbacks`);
    }
    await workQueue();
    await workerTick(true);                                                           // events raised by the evening queue work
    const checks = await verifyDay(d);
    report.push({ day: dayIndex + 1, date: d, scenario: day.scenario, metrics: await metrics(d), checks, daily_close: day.close, notes: day.notes, errors: day.errors });
    process.stderr.write(`day ${dayIndex + 1} ${d} ${day.scenario}: requested ${day.requested}, accepted ${day.accepted}, checks ${checks.filter((c) => c.ok).length}/${checks.length}, errors ${day.errors.length}\n`);
  }
  const briefing = (await as(U.founder)((q) => q<{ cc: unknown }>("select public.command_center() cc")))[0]!.cc;
  const nextWeek = await sql<{ on_date: string; n: number }>("select on_date::text, count(*)::int n from public.recurring_generation_log where on_date > $1 group by 1 order by 1", [DAYS[6]]);
  const batches = await sql("select status, count(*)::int n from public.payout_instructions group by 1");
  const sum = (k: string) => report.reduce((a, r) => a + Number((r.metrics as Record<string, unknown>)[k] ?? 0), 0);
  const week = Object.fromEntries(["requested", "accepted", "rejected", "deferred", "completed", "failed", "routes", "engaged_hours", "loaded_miles_estimated", "empty_miles_estimated",
    "route_compensation_cents", "courier_gross_cents", "courier_net_est_cents", "revenue_cents", "variable_expense_cents", "platform_contribution_cents", "fixed_allocation_cents",
    "operating_profit_cents", "cash_collected_cents", "founder_earnings_cents", "founder_driving_pay_cents", "founder_workload_minutes_modelled", "interventions_opened", "interventions_resolved"]
    .map((k) => [k, +sum(k).toFixed(2)]));
  Object.assign(week, { deliveries_per_engaged_hour: week.engaged_hours ? +(Number(week.completed) / Number(week.engaged_hours)).toFixed(2) : null,
    checks_passed: report.reduce((a, r) => a + (r.checks as { ok: boolean }[]).filter((c) => c.ok).length, 0), checks_total: report.reduce((a, r) => a + (r.checks as unknown[]).length, 0),
    errors: report.reduce((a, r) => a + (r.errors as unknown[]).length, 0) });
  // per courier, for the D-047 / courier targets: >= $20 per hour excluding tips, >= 3 deliveries per hour, <= 20% empty miles
  const perCourier = [];
  for (const c of couriers) {
    const [r] = await sql<{ engaged_min: string; loaded: string; routes: number; deliveries: number; avail_h: string; gross: string; tips: string }>(`select
        (select coalesce(sum(est_minutes),0) from public.routes where courier_user_id = $1 and status = 'completed')::text engaged_min,
        (select coalesce(sum(total_miles),0) from public.routes where courier_user_id = $1 and status = 'completed')::text loaded,
        (select count(*) from public.routes where courier_user_id = $1 and status = 'completed')::int routes,
        (select count(distinct e.order_id) from public.order_events e join public.route_stops s on s.order_id = e.order_id join public.routes r on r.id = s.route_id
          where e.to_status = 'delivered' and r.courier_user_id = $1 and r.status = 'completed')::int deliveries,
        (select coalesce(sum(extract(epoch from upper(during) - lower(during))) / 3600, 0) from public.courier_availability where courier_user_id = $1)::text avail_h,
        (select coalesce(sum(amount_cents),0) from public.journal_lines where account_code = '5000' and courier_user_id = $1)::text gross,
        (select coalesce(-sum(amount_cents),0) from public.journal_lines where account_code = '2300' and amount_cents < 0 and courier_user_id = $1)::text tips`, [c.id]);
    const eh = Number(r!.engaged_min) / 60, ah = Number(r!.avail_h), gross = Number(r!.gross), loaded = Number(r!.loaded), empty = emptyByCourier.get(c.id) ?? 0;
    perCourier.push({ courier: c.kind, routes: r!.routes, deliveries: r!.deliveries, available_hours: +ah.toFixed(1), engaged_hours: +eh.toFixed(1),
      utilization_pct: ah ? +(100 * eh / ah).toFixed(1) : null, gross_ex_tips_cents: gross, tips_cents: Number(r!.tips),
      gross_per_engaged_hour_cents: eh ? Math.round(gross / eh) : null, gross_per_available_hour_cents: ah ? Math.round(gross / ah) : null,
      deliveries_per_engaged_hour: eh ? +(r!.deliveries / eh).toFixed(2) : null, loaded_miles: +loaded.toFixed(1), empty_miles: +empty.toFixed(1),
      empty_miles_pct: loaded + empty ? +(100 * empty / (loaded + empty)).toFixed(1) : null,
      net_est_cents: gross - Math.round((loaded + empty) * 30) });
  }
  Object.assign(week, { empty_miles_pct: Number(week.loaded_miles_estimated) + Number(week.empty_miles_estimated)
    ? +(100 * Number(week.empty_miles_estimated) / (Number(week.loaded_miles_estimated) + Number(week.empty_miles_estimated))).toFixed(1) : null,
    founder_earnings_monthly_equiv_cents: Math.round(Number(week.founder_earnings_cents) * 52 / 12) });
  const end = await sql<{ status: string; n: number }>("select status, count(*)::int n from public.delivery_orders where id = any($1::uuid[]) group by 1 order by 1", [[...orderOrg.keys()]]);
  const out = { generated_by: "scripts/rehearsal/seven-day.ts", model: MODEL, label: CFG.label, seed: SEED, couriers: couriers.map((c) => ({ kind: c.kind, hours: c.hours })),
    merchants: merchants.map((m) => m.cat), clock: "controlled (libfaketime on the disposable database), America/Chicago days 2027-02-08..14",
    evidence_classes: { road_network: "NONE measured (all distances APPROXIMATE: haversine × detour)", routing: "estimated", providers: "synthetic (simulated payment provider, capture-only notifications, synthetic screening)", external: "NONE" },
    assumptions: { vehicle_cost_cents_per_mile: 30, fixed_cost_allocation: "active fixed costs / 28 days", founder_workload: "modelled minutes per recorded human action (see MINUTES in the script) + driving time" },
    week, per_courier: perCourier, end_of_week_orders: Object.fromEntries(end.map((x) => [x.status, x.n])), days: report, weekly_close: { founder_briefing: briefing, next_week_recurring: nextWeek, payout_instructions: batches } };
  await mkdir("docs/execution/evidence", { recursive: true });
  await writeFile(`docs/execution/evidence/seven-day-${MODEL}.json`, JSON.stringify(out, null, 2) + "\n");
  process.stderr.write(`week ${MODEL}: ${JSON.stringify(week)}\n`);
  await admin.end(); await closePool();
}
void main().catch(async (e) => { console.error(e); await admin.end().catch(() => undefined); await closePool(); process.exit(1); });

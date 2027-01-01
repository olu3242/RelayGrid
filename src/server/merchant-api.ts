import { createHash } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { dbErrorMessage, withService, withUser, type Q } from "./db";
import { log } from "./log";
import { clientAddress, hit } from "./rate-limit";
import { locateAndQuote } from "./services/locate";

/**
 * B121: a merchant's own system. A key stands for the person who made it, in one organization only: every command below runs as
 * that person, so the same permissions and checks apply as on the screens, and it stops when their access does.
 */
export interface Caller { key: string; org: string; user: string; as: <T>(fn: (q: Q) => Promise<T>) => Promise<T> }
export class ApiError extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message); } }

const answer = (status: number, body: unknown, headers?: Record<string, string>) => NextResponse.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
const STATUS: Record<string, [number, string]> = { "42501": [403, "not_allowed"], P0002: [404, "not_found"], "22023": [422, "not_possible"], "22P02": [422, "invalid"], "22007": [422, "invalid"], "22008": [422, "invalid"], "23514": [422, "invalid"], "23502": [422, "invalid"], "23505": [409, "conflict"], "40001": [409, "conflict"], "55000": [409, "not_available"] };

export async function merchantApi(req: NextRequest, fn: (c: Caller) => Promise<{ status?: number; body: unknown }>) {
  try {
    const key = /^Bearer (rgk_[0-9a-f]{48})$/.exec(req.headers.get("authorization") ?? "")?.[1];
    const found = key ? (await withService(null, (q) => q<{ k: { id: string; organization: string; user: string } | null }>("select public.use_api_key($1) k", [createHash("sha256").update(key).digest("hex")])))[0]!.k : null;
    if (!found) {
      const l = await hit("api_denied_ip", clientAddress(req.headers));
      return l.allowed ? answer(401, { error: { code: "no_key", message: "Send a valid key: Authorization: Bearer rgk_…" } }) : answer(429, { error: { code: "slow_down", message: "Too many requests without a valid key." } }, { "retry-after": String(l.retryAfterSeconds) });
    }
    const l = await hit("api_key", found.id);
    if (!l.allowed) return answer(429, { error: { code: "slow_down", message: "Too many requests." } }, { "retry-after": String(l.retryAfterSeconds) });
    const r = await fn({ key: found.id, org: found.organization, user: found.user, as: (f) => withUser({ sub: found.user }, f) });
    return answer(r.status ?? 200, r.body);
  } catch (e) {
    if (e instanceof ApiError) return answer(e.status, { error: { code: e.code, message: e.message } });
    const [status, code] = STATUS[(e as { code?: string }).code ?? ""] ?? [500, "failed"];
    if (status === 500) log.error("merchant api request failed", { error: (e as Error).message });
    return answer(status, { error: { code, message: status === 500 ? "Something went wrong here. Send the same request again." : dbErrorMessage(e) } });
  }
}

const time = z.iso.datetime({ offset: true });
const Order = z.strictObject({
  reference: z.string().trim().min(1).max(80),
  pickup: z.strictObject({ address: z.string().min(5).max(300), zip: z.string().regex(/^\d{5}$/), lat: z.number().optional(), lng: z.number().optional(), contact_name: z.string().max(120).optional(), contact_phone: z.string().max(40).optional(), instructions: z.string().max(500).optional() }),
  dropoff: z.strictObject({ address: z.string().min(5).max(300), zip: z.string().regex(/^\d{5}$/), lat: z.number().optional(), lng: z.number().optional(), name: z.string().min(1).max(120), phone: z.string().min(7).max(40), instructions: z.string().max(500).optional() }),
  packages: z.int().min(1).max(50).default(1), weight_grams: z.int().min(1).max(45000).optional(),
  service_level: z.enum(["standard", "scheduled", "express"]).default("standard"),
  window: z.strictObject({ start: time, end: time }).optional(),
  updates: z.strictObject({ email: z.email().optional(), sms: z.boolean().default(false), agreed: z.literal(true) }).optional(),
  // nobody is booked at a price they have not seen: the sender says what it accepts
  confirm_up_to_cents: z.int().min(1).max(1_000_000).optional(), ready: z.boolean().default(false),
});
export const Command = z.discriminatedUnion("action", [z.strictObject({ action: z.literal("confirm"), up_to_cents: z.int().min(1).max(1_000_000) }), z.strictObject({ action: z.literal("ready") }),
  z.strictObject({ action: z.literal("cancel"), reason: z.string().trim().min(3).max(300) }), z.strictObject({ action: z.literal("move"), start: time, end: time, price_change_percent: z.number().optional() }),
  z.strictObject({ action: z.literal("pickup"), ready_in_minutes: z.int().min(0).max(240), note: z.string().trim().max(200).optional() })]);

export async function readBody<T>(req: NextRequest, schema: z.ZodType<T>): Promise<T> {
  const text = await req.text();
  if (text.length > 20_000) throw new ApiError(413, "too_large", "The request is too large.");
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new ApiError(400, "invalid", "The request is not JSON."); }
  const r = schema.safeParse(raw);
  if (!r.success) throw new ApiError(422, "invalid", r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; "));
  return r.data;
}

const VIEW = `select id::text, merchant_reference reference, status, quoted_price_cents price_cents, window_start, window_end, hold_reason, created_at,
  coalesce((select jsonb_agg(jsonb_build_object('status', e.to_status, 'at', e.created_at) order by e.id) from public.order_events e where e.order_id = o.id and e.event = 'status_changed'), '[]') history
  from public.delivery_orders o where o.organization_id = $1`;
type View = { id: string; reference: string | null; status: string; price_cents: number | null; window_start: Date | null; window_end: Date | null; hold_reason: string | null; created_at: Date; history: unknown[] };
export async function viewOrder(c: Caller, id: string): Promise<View> {
  const [o] = /^[0-9a-f-]{36}$/.test(id) ? await c.as((q) => q<View>(`${VIEW} and o.id = $2`, [c.org, id])) : [];
  if (!o) throw new ApiError(404, "not_found", "There is no such order.");
  return o;
}
export async function listOrders(c: Caller, p: URLSearchParams) {
  const reference = p.get("reference"), limit = Math.min(Math.max(Number(p.get("limit")) || 20, 1), 100), before = p.get("before");
  if (before && !time.safeParse(before).success) throw new ApiError(422, "invalid", "before: must be a time such as 2027-01-05T15:00:00Z");
  return c.as((q) => q<View>(`${VIEW} and ($2::text is null or o.merchant_reference = $2) and ($3::timestamptz is null or o.created_at < $3) order by o.created_at desc limit $4`, [c.org, reference, before, limit]));
}

const PRICE_NOTE = (o: View) => `The price is $${((o.price_cents ?? 0) / 100).toFixed(2)}, more than you allowed. Nothing was booked.`;
async function confirm(c: Caller, o: View, upTo: number) {
  await c.as((q) => q("select public.reopen_expired_quote($1)", [o.id]));
  let now = await viewOrder(c, o.id);
  if (now.status === "draft") { await quote(c, o.id); now = await viewOrder(c, o.id); }
  if (now.status !== "quoted") throw new ApiError(422, "not_possible", `An order that is ${now.status.replaceAll("_", " ")} cannot be booked.`);
  if (now.price_cents! > upTo) throw new ApiError(409, "price_too_high", PRICE_NOTE(now));
  await c.as((q) => q("select public.transition_order($1, 'confirmed', null)", [o.id]));
}
async function quote(c: Caller, id: string) {
  const r = await locateAndQuote(c.user, id);
  if (!r.economically_viable) throw new ApiError(422, "on_hold", `This delivery cannot be booked as it is: ${r.reasons.join("; ")}`);
}

/** The same `Idempotency-Key` (or reference, when there is none) never makes a second order: a repeat picks up where the first stopped. */
export async function createFromApi(c: Caller, req: NextRequest) {
  const b = await readBody(req, Order), idem = req.headers.get("idempotency-key") ?? b.reference;
  if (idem.length > 150) throw new ApiError(422, "invalid", "Idempotency-Key: at most 150 characters");
  const make = () => c.as(async (q) => (await q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [c.org, JSON.stringify({
    merchant_reference: b.reference, pickup_address: b.pickup.address, pickup_postal_code: b.pickup.zip, pickup_lat: b.pickup.lat ?? null, pickup_lng: b.pickup.lng ?? null, pickup_contact_name: b.pickup.contact_name ?? null,
    pickup_contact_phone: b.pickup.contact_phone ?? null, pickup_instructions: b.pickup.instructions ?? null, dropoff_address: b.dropoff.address, dropoff_postal_code: b.dropoff.zip, dropoff_lat: b.dropoff.lat ?? null, dropoff_lng: b.dropoff.lng ?? null,
    recipient_name: b.dropoff.name, recipient_phone: b.dropoff.phone, dropoff_instructions: b.dropoff.instructions ?? null, package_count: b.packages, weight_grams: b.weight_grams ?? null, service_level: b.service_level, source: "api",
    window_start: b.window?.start ?? null, window_end: b.window?.end ?? null }), `merchant-api:${idem}`]))[0]!.id);
  // the same request at the same moment: the second asks again and gets the order the first one made
  const id = await make().catch((e: { code?: string }) => { if (e.code === "23505") return make(); throw e; });
  const warnings: { code: string; message: string }[] = [];
  let o = await viewOrder(c, id);
  const step = async (fn: () => Promise<unknown>) => {
    const was = o.status;
    try { await fn(); return true; } catch (e) {
      if ((await viewOrder(c, id)).status !== was) return true;                               // the same request, sent twice at once, already did it
      const code = e instanceof ApiError ? e.code : STATUS[(e as { code?: string }).code ?? ""]?.[1];
      if (code === undefined && (e as { code?: string }).code) throw e;                      // a fault of ours, not of the order
      warnings.push({ code: code ?? "not_priced", message: dbErrorMessage(e) }); return false;
    } finally { o = await viewOrder(c, id); }
  };
  if (b.updates && o.status === "draft") await step(() => c.as((q) => q("select public.set_recipient_contact($1, $2, $3, true)", [id, b.updates!.email ?? null, b.updates!.sms])));
  let ok = o.status !== "draft" || await step(() => quote(c, id));
  if (ok && o.status === "quoted" && b.confirm_up_to_cents) ok = await step(() => confirm(c, o, b.confirm_up_to_cents!));
  if (ok && o.status === "confirmed" && b.ready) await step(() => c.as((q) => q("select public.transition_order($1, 'ready_for_pickup', null)", [id])));
  return { status: 201, body: { order: o, warnings, ...(warnings.some((w) => /time/.test(w.message)) ? { free_times: await freeTimes(c) } : {}) } };
}

export async function commandOrder(c: Caller, id: string, cmd: z.infer<typeof Command>) {
  const o = await viewOrder(c, id);
  if (cmd.action === "confirm") await confirm(c, o, cmd.up_to_cents);
  else if (cmd.action === "move") {
    await c.as((q) => q("select public.move_order_time($1, $2, $3)", [id, cmd.start, cmd.end]));
    if ((await viewOrder(c, id)).status === "draft") await quote(c, id);   // B128: the time changed the price; it is booked with "confirm", as before
  } else if (cmd.action === "pickup") await c.as((q) => q("select public.set_pickup_ready($1, $2, $3)", [id, cmd.ready_in_minutes, cmd.note ?? null]));
  else await c.as((q) => q("select public.transition_order($1, $2, $3)", [id, cmd.action === "ready" ? "ready_for_pickup" : "cancelled", cmd.action === "cancel" ? cmd.reason : null]));
  return { body: { order: await viewOrder(c, id) } };
}
export const freeTimes = (c: Pick<Caller, "as">) => c.as((q) => q<{ start: Date; end: Date; price_change_percent: number }>('select starts_at start, ends_at "end", bps / 100.0::float8 price_change_percent from public.delivery_time_options(12)'));

import { afterAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { closePool, type Q } from "@/server/db";
import type { Geocoder } from "@/server/adapters/routing";
import { confirmAtSeenPrice, locateAndQuote, priceRecurring } from "@/server/services/locate";
import { tick } from "@/server/worker";
import { as, ORG, U, uniq } from "./_flows";

/** B87/B89: what depends on time passing. Moving a quote's expiry stands in for waiting 30 minutes. */
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const sql = async <T>(text: string, p: unknown[] = []) => (await admin.query(text, p)).rows as T[];
afterAll(async () => { await admin.end(); await closePool(); });

const order = (extra: object = {}) => ({ pickup_address: "1100 S Alamo St", pickup_postal_code: "78210", pickup_lat: 29.4106, pickup_lng: -98.4936, dropoff_address: "6000 Broadway", dropoff_postal_code: "78209",
  dropoff_lat: 29.4760, dropoff_lng: -98.4651, recipient_name: "Synthetic Recipient", recipient_phone: "+1 210 555 0142", package_count: 1, ...extra });
const run = <T>(fn: (q: Q) => Promise<T>) => as(U.alamo)(fn);
const status = async (id: string) => (await sql<{ status: string }>("select status from public.delivery_orders where id = $1", [id]))[0]!.status;
async function quoted() {
  const id = await run(async (q) => (await q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ORG.alamo, JSON.stringify(order()), uniq("daily-order")]))[0]!.id);
  await locateAndQuote(U.alamo, id, null);
  return id;
}
async function expire(id: string, shownCents?: number) {
  await sql("alter table public.order_quotes disable trigger user");
  await sql("update public.order_quotes set valid_until = now() - interval '1 minute' where order_id = $1", [id]);
  await sql("alter table public.order_quotes enable trigger user");
  if (shownCents) await sql("update public.delivery_orders set quoted_price_cents = $2 where id = $1", [id, shownCents]);
}

describe("B89 confirming after the quote expired", () => {
  it("books directly when the price has not moved", async () => {
    const id = await quoted(); await expire(id);
    expect(await confirmAtSeenPrice(run, U.alamo, id)).toContain("confirmed");
    expect(await status(id)).toBe("confirmed");
  });
  it("shows a changed price and does not book it until it is confirmed again", async () => {
    const id = await quoted(); await expire(id, 101);
    expect(await confirmAtSeenPrice(run, U.alamo, id)).toMatch(/new price is \$\d+\.\d\d \(was \$1\.01\)/);
    expect(await status(id)).toBe("quoted");
    expect(await confirmAtSeenPrice(run, U.alamo, id)).toContain("confirmed");
  });
  it("refuses another merchant's order", async () => {
    const id = await quoted(); await expire(id);
    await expect(confirmAtSeenPrice(as(U.customer), U.customer, id)).rejects.toThrow("Order not found");
    expect(await status(id)).toBe("quoted");
  });
});

describe("B87 recurring orders are priced once each", () => {
  it("prices located drafts, retries a failed lookup, and two workers never price the same order", async () => {
    await sql("update public.recurring_generation_log set pricing = null");
    const geocoder: Geocoder = { id: "test", geocode: async (a) => (a.startsWith("6000 Broadway") ? { lat: 29.476, lng: -98.4651, postalCode: "78209", quality: "APPROXIMATE", source: "test", displayName: null } : null) };
    const make = (name: string, extra: object) => run(async (q) => (await q<{ id: string }>("select public.upsert_recurring_schedule(null, $1, $2, $3, '{0,1,2,3,4,5,6}', '09:00', '12:00', current_date, null, true)::text id",
      [ORG.alamo, name, JSON.stringify(order({ dropoff_lat: null, dropoff_lng: null, ...extra }))]))[0]!.id);
    const good = await make(uniq("good"), {}), bad = await make(uniq("bad"), { dropoff_address: "1 Nowhere Rd" });
    await sql("select public.generate_due_recurring_orders()");
    const [a, b] = await Promise.all([priceRecurring(25, geocoder), priceRecurring(25, geocoder)]);
    expect(a.priced + b.priced).toBe(1); expect(a.retry + b.retry).toBe(1);
    const log = async (s: string) => (await sql<{ pricing: string; status: string; notes: number }>(`select g.pricing, d.status, (select count(*)::int from public.notifications n where n.order_id = d.id) notes
      from public.recurring_generation_log g join public.delivery_orders d on d.id = g.order_id where g.schedule_id = $1`, [s]))[0];
    expect(await log(good)).toEqual({ pricing: "priced", status: "quoted", notes: 1 });
    expect(await log(bad)).toEqual({ pricing: "pending", status: "draft", notes: 0 });
    for (let i = 0; i < 2; i++) { await sql("update public.recurring_generation_log set pricing_next_at = now() where schedule_id = $1", [bad]); await priceRecurring(25, geocoder); }
    expect(await log(bad)).toEqual({ pricing: "attention", status: "draft", notes: 1 });
    await sql("update public.recurring_schedules set active = false where id = any($1)", [[good, bad]]);
  });
});

describe("worker tick", () => {
  it("still sends its heartbeat when the identity provider key is missing", async () => {
    vi.stubEnv("AUTH_MODE", "supabase"); vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:1"); vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    const id = uniq("worker-no-key");
    try { await tick(id); } finally { vi.unstubAllEnvs(); }
    expect(await sql("select worker_id from app_private.worker_heartbeats where worker_id = $1", [id])).toHaveLength(1);
  });
});

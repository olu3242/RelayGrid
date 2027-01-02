import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import pg from "pg";

/** The street map: who sees what on it, and that a mouse, a keyboard and a reader of plain text all get there. Runs last: it adds its own route. */
test.use({ storageState: { cookies: [], origins: [] }, viewport: { width: 1280, height: 900 } });
const DROPS = [["MAP-1", "5500 Broadway", 29.4705, -98.463], ["MAP-2", "7300 Callaghan Rd", 29.5085, -98.575], ["MAP-3", "14000 Blanco Rd", 29.556, -98.493], ["MAP-4", "2000 Austin Hwy", 29.5, -98.42]] as const;
test.beforeAll(async () => {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  try {
    if ((await db.query("select 1 from public.delivery_orders where merchant_reference = 'MAP-1'")).rowCount) return;            // a restarted worker finds them already there
    await db.query("begin"); await db.query("set local session_replication_role = replica");                     // test rows only: no events, no messages
    const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0]!.id as string;
    const org = await one("select id from public.organizations where kind = 'merchant' and name = 'Alamo Florist'"), area = await one("select id from public.territories order by created_at limit 1"), eve = await one("select id from auth.users where email = 'eve@couriers.test'");
    await db.query("update public.routes set status = 'completed' where courier_user_id = $1 and status in ('assigned','in_progress')", [eve]);
    const route = await one(`insert into public.routes(territory_id, status, planned_start, est_minutes, total_miles, distance_source, revenue_cents, target_courier_pay_cents, courier_user_id, courier_pay_cents)
      values ($1, 'in_progress', now(), 60, 12, 'approximate', 3000, 2000, $2, 2000) returning id`, [area, eve]);
    for (const [i, [ref, to, lat, lng]] of DROPS.entries()) {
      const onRoute = i < 2, order = await one(`insert into public.delivery_orders(requested_by, organization_id, territory_id, status, merchant_reference, pickup_address, pickup_postal_code, pickup_lat, pickup_lng, dropoff_address, dropoff_postal_code, dropoff_lat, dropoff_lng, quoted_price_cents, route_id)
        values ($1, $2, $3, $4, $5, $10, '78215', $11, $12, $6, '78209', $7, $8, 1500, $9) returning id`, [eve, org, area, onRoute ? "picked_up" : "ready_for_pickup", ref, to, lat, lng, onRoute ? route : null, ...(onRoute ? ["1130 Broadway", 29.4378, -98.4795] : ref === "MAP-3" ? ["900 S Zarzamora St", 29.405, -98.535] : ["5000 Walzem Rd", 29.58, -98.39])]);
      if (onRoute) await db.query(`insert into public.route_stops(route_id, seq, order_id, kind, address, postal_code, lat, lng, completed_at) values ($1, $2, $3, 'pickup', '1130 Broadway', '78215', 29.4378, -98.4795, now()), ($1, $4, $3, 'dropoff', $5, '78209', $6, $7, null)`, [route, i + 1, order, i + 3, to, lat, lng]);
    }
    await db.query("insert into public.courier_positions(courier_user_id, route_id, lat, lng) values ($1, $2, 29.489, -98.515) on conflict (courier_user_id) do update set route_id = excluded.route_id, lat = excluded.lat, lng = excluded.lng, at = now()", [eve, route]);
    await db.query("commit");
  } finally { await db.end(); }
});
async function signIn(page: Page, email: string, to: string) {
  await page.context().clearCookies(); await page.goto("/signin"); await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click(); await page.waitForURL(/\/app\/[a-z]/); await page.goto(to);
}
const map = (page: Page, name: RegExp) => page.getByRole("group", { name });
const frame = (page: Page, name: RegExp) => map(page, name).locator("svg").first().getAttribute("viewBox").then((v) => v!.split(" ").map(Number) as [number, number, number, number]);

test("operations sees routes, waiting orders and streets, and can move around by mouse and keyboard", async ({ page }) => {
  const broken: string[] = []; page.on("console", (m) => m.type() === "error" && broken.push(m.text()));
  await signIn(page, "ops@relaygrid.test", "/app/ops"); const M = /^Map of routes/, m = map(page, M);
  await expect(m.getByText("San Antonio", { exact: true })).toBeAttached(); await expect(m.getByText("© OpenStreetMap contributors")).toBeVisible();
  await m.getByRole("button", { name: "Drop-off 4: MAP-2" }).click(); await expect(m.getByText("7300 Callaghan Rd, picked up")).toBeVisible(); await expect(m.getByRole("link", { name: "MAP-2" })).toHaveAttribute("href", /\/app\/orders\//);
  await page.keyboard.press("Escape"); await expect(m.getByRole("link", { name: "MAP-2" })).toBeHidden();

  const start = await frame(page, M);
  await m.getByRole("button", { name: "Zoom in" }).click(); const near = await frame(page, M); expect(near[2]).toBeLessThan(start[2] * .7);
  await m.focus(); await page.keyboard.press("ArrowRight"); expect((await frame(page, M))[0]).toBeGreaterThan(near[0]); await page.keyboard.press("-"); expect((await frame(page, M))[2]).toBeGreaterThan(near[2]);
  await m.getByRole("button", { name: "Show all places" }).click(); expect(await frame(page, M)).toEqual(start);
  const box = (await m.boundingBox())!; await page.mouse.move(box.x + 60, box.y + box.height - 60); await page.mouse.down(); await page.mouse.move(box.x + 160, box.y + box.height - 90, { steps: 4 }); await page.mouse.up();
  const dragged = await frame(page, M); expect(dragged[0]).toBeLessThan(start[0]); expect(dragged[1]).toBeGreaterThan(start[1]);
  await page.mouse.wheel(0, 200); await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0); expect(await frame(page, M)).toEqual(dragged);      // plain scrolling belongs to the page

  for (let i = 0; i < 6; i++) await m.getByRole("button", { name: "Zoom in" }).click();
  await expect(m.locator("svg text").filter({ hasText: /(Street|Avenue|Road|Drive|Boulevard)$/ }).first()).toBeAttached();                                          // street names up close
  expect(broken).toEqual([]);
});

test("choosing a route leaves only that route; the list says the same in words", async ({ page }) => {
  await signIn(page, "ops@relaygrid.test", "/app/ops"); const m = map(page, /^Map of routes/), list = page.locator("figure details").first();
  await list.locator("summary").click(); await expect(list.getByRole("listitem").filter({ hasText: "MAP-3" })).toContainText("Waiting for a route");
  const show = page.getByRole("combobox", { name: "Show" }), mine = (await show.locator("option").allTextContents()).find((t) => /eve.*in progress/i.test(t))!;
  await show.selectOption({ label: mine }); await expect(m.getByRole("button", { name: /MAP-3/ })).toHaveCount(0);
  await expect(m.getByRole("button", { name: "Drop-off 4: MAP-2" })).toBeVisible();
});

test("courier, shop and recipient pages show only their own places", async ({ page }) => {
  await signIn(page, "eve@couriers.test", "/app/courier"); let m = map(page, /^Map of your route/);
  await expect(m.getByRole("button", { name: "Drop-off 4: 7300 Callaghan Rd" })).toBeVisible(); await expect(m.getByRole("button", { name: /You$/ })).toBeVisible(); await expect(page.locator("figure")).not.toContainText("14000 Blanco Rd");

  await signIn(page, "dispatch@alamo-florist.test", "/app/merchant"); m = map(page, /^Map of your open deliveries/);
  await expect(m.getByRole("button", { name: "Drop-off: MAP-3" })).toBeVisible(); await expect(m.getByRole("button", { name: /^Courier/ })).toHaveCount(0);                     // where a courier is stays with operations
  await page.locator("figure details summary").first().click(); await page.locator("figure details").getByRole("link", { name: "MAP-3" }).click(); await expect(page.getByRole("heading", { level: 1 })).toContainText("MAP-3");
  await expect(map(page, /^Map of this delivery/).getByRole("button", { name: /14000 Blanco Rd/ })).toBeVisible();
});

test("on a phone the map fits, passes the accessibility rules, and the page still shows places when streets cannot load", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await signIn(page, "ops@relaygrid.test", "/app/ops"); const m = map(page, /^Map of routes/);
  await expect(m.getByText("San Antonio", { exact: true })).toBeAttached(); expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  await page.locator("figure").first().scrollIntoViewIfNeeded(); await m.evaluate((e) => e.scrollIntoView({ block: "center" }));                      // colours are judged where they are read: cards fade in while they scroll into view
  const bad = (await new AxeBuilder({ page }).include("figure").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations;
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 200)).join(" | ")}`)).toEqual([]);
  await page.route("**/map/**", (r) => r.abort()); await page.reload(); await expect(m.getByText("The streets did not load.")).toBeVisible(); await expect(m.getByRole("button", { name: "Drop-off 4: MAP-2" })).toBeVisible();
});

test("no stop starts under the zoom buttons or another pin, whatever the phone", async ({ page }) => {
  await signIn(page, "ops@relaygrid.test", "/app/ops");
  for (const [width, height] of [[360, 800], [390, 844], [768, 1024], [1366, 768]] as const) {                     // MAP-4 is collected in the top right corner, where the buttons are
    await page.setViewportSize({ width, height }); const m = map(page, /^Map of routes/), pins = m.locator("button[aria-expanded]"); await expect(m.getByRole("button", { name: /MAP-4/ })).toBeVisible(); await m.evaluate((e) => e.scrollIntoView({ block: "center" }));
    await expect.poll(() => pins.evaluateAll((all) => all.filter((b) => { const r = b.getBoundingClientRect(); return [[.15, .5], [.85, .5], [.5, .15], [.5, .85]].some(([x, y]) => !b.contains(document.elementFromPoint(r.left + r.width * x!, r.top + r.height * y!))); }).map((b) => b.getAttribute("aria-label"))), { message: `${width}x${height}` }).toEqual([]);
  }
});

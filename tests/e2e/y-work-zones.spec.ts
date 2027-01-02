import { expect, test, type Page } from "@playwright/test";
import { closePool, withService } from "@/server/db";
import { dispatchRoute, planTerritory } from "@/server/services/operations";
import { as, readyOrder, U } from "./_orders";
import { settled } from "./_settled";

// A courier's and a dispatcher's hours start and end with a button; zones are planned, opened with reasons, and hold their limits.
const CENTRAL = "20000000-0000-0000-0000-000000000001";
const service = <T extends object>(sql: string, p: unknown[] = []) => withService(null, (q) => q<T>(sql, p));
test.afterAll(async () => {                                              // later suites need the seeded area open and nobody at work
  await service("update public.territories set status = 'suspended' where id <> $1 and status = 'pilot'", [CENTRAL]);
  await service("update public.territories set status = 'pilot' where id = $1", [CENTRAL]);
  await service("update public.work_sessions set ended_at = now() where ended_at is null");
  await closePool();
});
async function signIn(page: Page, email: string, url: string) {
  await page.goto("/signin"); await page.getByLabel("Email").fill(email); await settled(page);
  await page.getByRole("button", { name: "Continue" }).click(); await page.waitForURL(/\/app\//); await page.goto(url); await settled(page);
}
const card = (page: Page, name: string) => page.locator("section").filter({ has: page.getByRole("heading", { name, exact: true }) });

test("a courier starts, gets an offer, ends; dispatch sees each step and the offer is gone", async ({ browser }) => {
  const before = await service<{ id: string; d: string }>("select id::text, during::text d from public.courier_availability where courier_user_id = $1", [U.courier]);
  await service("delete from public.courier_availability where courier_user_id = $1", [U.courier]);
  const eve = await (await browser.newContext()).newPage(), ops = await (await browser.newContext()).newPage();
  await signIn(eve, "eve@couriers.test", "/app/courier"); await signIn(ops, "ops@relaygrid.test", "/app/ops");
  const mine = eve.getByRole("status", { name: "Your working hours" }), duty = ops.getByRole("status", { name: "Dispatch hours" }), who = card(ops, "Who is working"), eveRow = who.getByRole("row").filter({ hasText: "working" });   // another seeded courier only has planned hours
  await expect(mine).toContainText("You are off"); await expect(duty).toContainText("You are off"); await expect(who).toContainText("Nobody is on dispatch");

  await card(ops, "Dispatch hours").getByRole("button", { name: "Start working" }).click(); await expect(duty).toContainText("You are working");
  await eve.getByRole("button", { name: "Start working" }).click(); await expect(eve.getByText(/You are working until \d+:\d\d [AP]M\./)).toBeVisible();
  await expect(mine).toContainText(/Since .* until/);
  await ops.reload(); await expect(eveRow).toHaveCount(1); await expect(who).toContainText("On dispatch: ");

  const order = await readyOrder("WORK-OFFER");
  await withService(U.ops, (q) => planTerritory(q, CENTRAL, new Date(Date.now() + 20 * 60e3)));
  const [o] = await service<{ r: string }>("select route_id::text r from public.delivery_orders where id = $1", [order]);
  await withService(U.ops, (q) => dispatchRoute(q, o!.r, 3));
  await eve.reload(); await expect(eve.getByRole("button", { name: /Accept/ }).first()).toBeVisible();
  await eve.getByRole("button", { name: "End working hours" }).click(); await expect(eve.getByText(/Your hours have ended\. (No new offers come|Please finish)/)).toBeVisible();
  await expect(mine).toContainText("You are off"); await expect(eve.getByRole("button", { name: /Accept/ })).toHaveCount(0);
  expect((await service<{ s: string }>("select status s from public.route_offers where route_id = $1 and courier_user_id = $2", [o!.r, U.courier]))[0]!.s).toBe("expired");
  await ops.reload(); await who.getByText("Ended in the last day").click(); await expect(who.getByRole("listitem").first()).toBeVisible();

  await eve.getByRole("button", { name: "Start working" }).click(); await expect(mine).toContainText("You are working");
  await ops.reload(); await eveRow.getByLabel(/Why end the hours of/).fill("no answer by phone"); await eveRow.getByRole("button", { name: /End the hours of/ }).click(); await expect(ops.getByText("Hours ended.")).toBeVisible();
  await eve.reload(); await expect(mine).toContainText("You are off"); await expect(mine).toContainText("Operations ended your hours: no answer by phone");
  await card(ops, "Dispatch hours").getByRole("button", { name: "End working hours" }).click(); await expect(duty).toContainText("You are off");

  await as(U.alamo)((q) => q("select public.transition_order($1, 'cancelled', 'test over')", [order])).catch(() => undefined);
  await service("delete from public.courier_availability where courier_user_id = $1", [U.courier]);
  for (const a of before) await service("insert into public.courier_availability (id, courier_user_id, during) values ($1, $2, $3::tstzrange)", [a.id, U.courier, a.d]);
  await eve.context().close(); await ops.context().close();
});

test("head office adds the proposed zones, enters a partner's price, opens Medical Center, and its hours hold", async ({ page }) => {
  await signIn(page, "hq@relaygrid.test", "/app/zones");
  await page.getByRole("button", { name: "Add the four proposed zones" }).click(); await expect(page.getByText("None of them takes orders yet.")).toBeVisible();
  const med = card(page, "Medical Center");
  for (const t of ["78229, 78240", "planned", "$45.00 at 50", "$100 needs 105 a day"]) await expect(med).toContainText(t);
  const map = card(page, "Map"), frame = (await map.getByRole("group", { name: /Map of delivery zones/ }).boundingBox())!;
  for (const n of ["Medical Center", "Brooks / City Base", "Stone Oak", "Downtown / Pearl"]) { const b = (await map.getByRole("button", { name: new RegExp(n) }).boundingBox())!; expect(b.y, n).toBeGreaterThanOrEqual(frame.y); expect(b.y + b.height, n).toBeLessThanOrEqual(frame.y + frame.height); }
  await med.getByText("Enter a delivery partner's price").click(); await med.getByLabel("Partner").fill("OneRail"); await med.getByLabel("Price per delivery ($)").fill("8.75"); await med.getByLabel("Deliveries a day").fill("40"); await med.getByLabel("Valid until").fill("2099-01-01");
  await med.getByRole("button", { name: "Save price" }).click(); await expect(med).toContainText("OneRail: $8.75 per delivery, 40 a day");
  await med.getByText("Open this zone").click(); await med.getByLabel("Why now").fill("start"); await med.getByRole("button", { name: "Open Medical Center" }).click();
  await expect(page.getByText(/0 of 3 anchor merchants committed.*write in a sentence/)).toBeVisible();
  await med.getByText("Open this zone").click(); await med.getByLabel("Why now").fill("a dry run with one friendly shop"); await med.getByRole("button", { name: "Open Medical Center" }).click();
  await expect(page.getByText("Medical Center is open for orders. Paused: San Antonio Central.")).toBeVisible(); await expect(card(page, "San Antonio Central")).toContainText("paused");

  const book = (from: string, to: string) => as(U.alamo)((q) => q("select public.create_order($1, $2, $3)", ["10000000-0000-0000-0000-00000000000a", JSON.stringify({ pickup_address: "7400 Wurzbach", pickup_postal_code: "78229", pickup_lat: 29.51, pickup_lng: -98.57,
    dropoff_address: "9000 Huebner", dropoff_postal_code: "78240", dropoff_lat: 29.53, dropoff_lng: -98.6, recipient_name: "Synthetic", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 500, window_start: from, window_end: to }), `zone-${from}`]));
  await expect(book("2099-01-05T14:00:00Z", "2099-01-05T16:00:00Z")).rejects.toThrow("from 10:00 AM to 3:00 PM");       // 8 to 10 in the morning
  await book("2099-01-05T17:00:00Z", "2099-01-05T19:00:00Z");

  await med.getByText("Pause this zone").click(); await med.getByLabel("Why", { exact: true }).fill("the dry run is over"); await med.getByRole("button", { name: "Pause Medical Center" }).click(); await expect(page.getByText("Medical Center takes no new orders.")).toBeVisible();
});

test("on a phone both pages fit, and the start button is large enough to press", async ({ browser }) => {
  for (const [email, url] of [["eve@couriers.test", "/app/courier"], ["hq@relaygrid.test", "/app/zones"]] as const) {
    const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
    await signIn(page, email, url);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (url.endsWith("courier")) expect((await page.getByRole("button", { name: /Start working|End working hours/ }).first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.context().close();
  }
});

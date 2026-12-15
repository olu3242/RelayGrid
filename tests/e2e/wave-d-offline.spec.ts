import { test, expect, type Page } from "@playwright/test";
import { closePool, withService, withUser, type Q } from "@/server/db";
import { dispatchRoute, planTerritory, quoteDraftOrder } from "@/server/services/operations";

// B25 real-browser offline: G27 (offline capture + reconnect sync, reload with no signal), G28 (conflict surfaced, not
// overwritten), G17 upgrade (evidence replay is idempotent). Chromium only: Playwright's service-worker support is Chromium-based.
test.describe.configure({ mode: "serial" });

const U = { ops: "00000000-0000-0000-0000-0000000000f2", alamo: "00000000-0000-0000-0000-0000000000a2", courier: "00000000-0000-0000-0000-0000000000e1", courier2: "00000000-0000-0000-0000-0000000000e2" };
const ALAMO = "10000000-0000-0000-0000-00000000000a", TERRITORY = "20000000-0000-0000-0000-000000000001";
const as = (sub: string) => <T>(fn: (q: Q) => Promise<T>) => withUser({ sub, aal: "aal2" }, fn);

async function assignedOrder(ref: string, courier = U.courier) {
  const payload = { pickup_address: `${ref} 300 Alamo Plaza`, pickup_postal_code: "78205", pickup_lat: 29.4252, pickup_lng: -98.4946, dropoff_address: `${ref} 6000 Broadway`,
    dropoff_postal_code: "78209", dropoff_lat: 29.476, dropoff_lng: -98.4651, recipient_name: "Synthetic", recipient_phone: "+1 210 555 0100", package_count: 1, weight_grams: 1500, merchant_reference: ref };
  const [{ id }] = (await as(U.alamo)((q) => q<{ id: string }>("select public.create_order($1, $2, $3)::text id", [ALAMO, JSON.stringify(payload), `idem-${ref}`]))) as [{ id: string }];
  await withService(U.ops, (q) => quoteDraftOrder(q, id));
  await as(U.alamo)(async (q) => { await q("select public.transition_order($1, 'confirmed')", [id]); await q("select public.transition_order($1, 'ready_for_pickup')", [id]); });
  const plan = await withService(U.ops, (q) => planTerritory(q, TERRITORY, new Date(Date.now() + 3600e3)));
  const { offers } = await withService(U.ops, (q) => dispatchRoute(q, plan.created[0]!.routeId, 3));
  await as(courier)((q) => q("select public.accept_offer($1)", [offers.find((o) => o.courier === courier)!.offerId]));
  return id;
}
const orderStatus = async (id: string) => (await withService(null, (q) => q<{ status: string }>("select status from public.delivery_orders where id = $1", [id])))[0]!.status;
const syncState = (page: Page) => page.locator("[data-sync-state]");

async function signInCourier(page: Page, email = "eve@couriers.test") {
  await page.context().clearCookies();
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\//);
  await page.goto("/app/courier");
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.reload();                                                                   // now controlled by the SW: shell cached
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
}

test.afterAll(async () => { await closePool(); });

test("G27: steps captured with no signal survive a reload and sync on reconnect, exactly once", async ({ page, context }) => {
  const o = await assignedOrder("E2E-OFFLINE");
  await signInCourier(page);
  const stop = page.locator(`[data-offline-stop="pickup-${o}"]`);
  await expect(stop).toBeVisible();
  await expect(syncState(page)).toHaveText("ONLINE");

  await context.setOffline(true);
  await expect(syncState(page)).toHaveText("OFFLINE");
  await stop.getByRole("button", { name: /arrived pickup \(offline-safe\)/ }).click();
  await stop.getByLabel("Offline scan reference").fill("OFF-SCAN-1");
  await stop.getByRole("button", { name: "Queue ref" }).click();
  await stop.getByRole("button", { name: /picked up \(offline-safe\)/ }).click();
  await expect(page.locator("[data-pending]")).toHaveAttribute("data-pending", "3");
  expect(await orderStatus(o)).toBe("assigned");                                          // nothing reached the server

  await page.reload();                                                                   // no signal: served from the SW cache
  await expect(page.getByRole("heading", { name: "Offline-ready controls" })).toBeVisible();
  await expect(page.locator("[data-pending]")).toHaveAttribute("data-pending", "3");     // queue persisted in IndexedDB

  await context.setOffline(false);
  await expect(syncState(page)).toHaveText(/SYNCED|ONLINE/, { timeout: 15_000 });
  await expect.poll(() => orderStatus(o), { timeout: 10_000 }).toBe("picked_up");
  const custody = await withService(null, (q) => q<{ n: string }>("select count(*) n from public.custody_events where order_id = $1 and kind = 'pickup_scan'", [o]));
  expect(Number(custody[0]!.n)).toBe(1);

  // G17 upgrade: the device replays its whole queue after a lost response -> every step is a duplicate, nothing doubles.
  const replay = await page.evaluate(async () => {
    const items = await new Promise<{ clientEventId: string; capturedAt: string; event: Record<string, unknown> }[]>((res, rej) => {
      const r = indexedDB.open("relaygrid-courier", 1);
      r.onsuccess = () => { const g = r.result.transaction("queue").objectStore("queue").get("items"); g.onsuccess = () => res(g.result ?? []); g.onerror = () => rej(g.error); };
    });
    const res = await fetch("/api/courier/sync", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ events: items.map((i) => ({ clientEventId: i.clientEventId, capturedAt: i.capturedAt, ...i.event })) }) });
    return ((await res.json()) as { results: { status: string }[] }).results.map((x) => x.status);
  });
  expect(replay).toEqual(["duplicate", "duplicate", "duplicate"]);
  // left at picked_up (not ready_for_pickup), so later planning suites are unaffected
});

test("G28: an offline step the order has moved past is shown as a conflict, never applied over the newer state", async ({ page, context }) => {
  const o = await assignedOrder("E2E-CONFLICT", U.courier2);   // eve is still mid-route from G27
  await signInCourier(page, "ezra@couriers.test");
  const stop = page.locator(`[data-offline-stop="pickup-${o}"]`);
  await context.setOffline(true);
  await stop.getByRole("button", { name: /arrived pickup \(offline-safe\)/ }).click();
  await as(U.ops)((q) => q("select public.transition_order($1, 'on_hold', 'merchant asked to pause')", [o]));   // meanwhile, operations acts
  await context.setOffline(false);
  await expect(syncState(page)).toHaveText("CONFLICT", { timeout: 15_000 });
  await expect(page.locator('[data-queue-item="CONFLICT"]')).toContainText("order is now on hold");
  expect(await orderStatus(o)).toBe("on_hold");

  // sign-out cleanup: an unresolved step triggers a warning; accepting removes the queue and the cached shell (PII)
  let warned = "";
  page.once("dialog", (d) => { warned = d.message(); void d.accept(); });
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/app"));
  expect(warned).toContain("not confirmed by the server");
  const left = await page.evaluate(async () => ({ dbs: (await indexedDB.databases()).map((d) => d.name), caches: await caches.keys() }));
  expect(left.dbs).not.toContain("relaygrid-courier");
  expect(left.caches.filter((k) => k.startsWith("rg-courier"))).toEqual([]);
});

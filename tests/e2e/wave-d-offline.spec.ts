import { test, expect, type Page } from "@playwright/test";
import { MAX_PHOTO_BYTES } from "@/domains/evidence/photo";
import { largePng } from "./_photo";
import { closePool, withService } from "@/server/db";
import { as, assignedOrder, U } from "./_orders";

// B25 real-browser offline: G27 (offline capture + reconnect sync, reload with no signal), G28 (conflict surfaced, not
// overwritten), G17 upgrade (evidence replay is idempotent). Chromium only: Playwright's service-worker support is Chromium-based.
test.describe.configure({ mode: "serial" });

const orderStatus = async (id: string) => (await withService(null, (q) => q<{ status: string }>("select status from public.delivery_orders where id = $1", [id])))[0]!.status;
const syncState = (page: Page) => page.locator("[data-sync-state]");

async function signInCourier(page: Page, email = "eve@couriers.test") {
  await page.context().clearCookies({ name: /^rg_(?!view$)/ });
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
  await stop.getByLabel("Offline pickup photo").setInputFiles({ name: "counter.png", mimeType: "image/png", buffer: largePng(60, 40) });
  await expect(page.locator("[data-pending]")).toHaveAttribute("data-pending", "2");
  await stop.getByLabel("Offline scan reference").fill("OFF-SCAN-1");
  // two taps in the same instant: neither may overwrite the other
  const ref = await stop.getByRole("button", { name: "Queue ref" }).elementHandle(), picked = await stop.getByRole("button", { name: /picked up \(offline-safe\)/ }).elementHandle();
  await page.evaluate(([a, b]) => { (a as HTMLElement).click(); (b as HTMLElement).click(); }, [ref, picked]);
  await expect(page.locator("[data-pending]")).toHaveAttribute("data-pending", "4");
  expect(await orderStatus(o)).toBe("assigned");                                          // nothing reached the server

  await page.reload();                                                                   // no signal: served from the SW cache
  await expect(page.getByRole("heading", { name: "Offline-ready controls" })).toBeVisible();
  await expect(page.locator("[data-pending]")).toHaveAttribute("data-pending", "4");     // queue persisted in IndexedDB

  await context.setOffline(false);
  await expect(syncState(page)).toHaveText(/SYNCED|ONLINE/, { timeout: 15_000 });
  await expect.poll(() => orderStatus(o), { timeout: 10_000 }).toBe("picked_up");
  const custody = await withService(null, (q) => q<{ n: string }>("select count(*) n from public.custody_events where order_id = $1 and kind in ('pickup_scan','pickup_photo')", [o]));
  expect(Number(custody[0]!.n)).toBe(2);                                                  // the scan and the photo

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
  expect(replay).toEqual(["duplicate", "duplicate", "duplicate", "duplicate"]);
  // left at picked_up (not ready_for_pickup), so later planning suites are unaffected
});

test("offline photos: an oversized one is shrunk on the device, and several sync in requests the host accepts", async ({ page, context }) => {
  test.setTimeout(60_000);
  const [o] = (await withService(null, (q) => q<{ id: string }>("select id::text from public.delivery_orders where merchant_reference = 'E2E-OFFLINE'"))).map((r) => r.id) as [string];
  await as(U.courier)(async (q) => { for (const s of ["in_transit", "arrived_dropoff"]) await q("select public.transition_order($1, $2)", [o, s]); });
  await signInCourier(page);
  const sizes: number[] = [];
  page.on("request", (r) => { if (r.url().endsWith("/api/courier/sync")) sizes.push(r.postDataBuffer()?.length ?? 0); });
  const input = page.locator(`[data-offline-stop="dropoff-${o}"]`).getByLabel("Offline delivery photo");
  await context.setOffline(true);
  await expect(syncState(page)).toHaveText("OFFLINE");
  await input.setInputFiles({ name: "big.png", mimeType: "image/png", buffer: largePng() });
  await expect(page.locator("[data-pending]")).toHaveAttribute("data-pending", "1", { timeout: 15_000 });
  // two photos that already fit are kept byte for byte; together with the first they exceed one request
  const fits = [largePng(1000, 800), largePng(1000, 801)];
  for (const [i, buffer] of fits.entries()) {
    await input.setInputFiles({ name: `fits-${i}.png`, mimeType: "image/png", buffer });
    await expect(page.locator("[data-pending]")).toHaveAttribute("data-pending", String(i + 2), { timeout: 15_000 });
  }
  await context.setOffline(false);
  await expect(page.locator("[data-pending]")).toHaveAttribute("data-pending", "0", { timeout: 30_000 });
  const stored = await withService(null, (q) => q<{ t: string; n: number }>("select content_type t, size_bytes::int n from public.evidence_objects where order_id = $1 and storage_path in (select storage_path from public.custody_events where kind = 'delivery_photo') order by content_type", [o]));
  expect(stored.map((s) => s.t)).toEqual(["image/jpeg", "image/png", "image/png"]);
  expect(stored.filter((s) => s.t === "image/png").map((s) => s.n).sort()).toEqual(fits.map((b) => b.length).sort());
  expect(stored[0]!.n).toBeLessThanOrEqual(MAX_PHOTO_BYTES);
  expect(sizes.length).toBeGreaterThan(1);
  for (const n of sizes) expect(n).toBeLessThan(4_500_000);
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
  await page.getByText("My account").click(); await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/app"));
  expect(warned).toContain("not confirmed by the server");
  const left = await page.evaluate(async () => ({ dbs: (await indexedDB.databases()).map((d) => d.name), caches: await caches.keys() }));
  expect(left.dbs).not.toContain("relaygrid-courier");
  expect(left.caches.filter((k) => k.startsWith("rg-courier"))).toEqual([]);
});

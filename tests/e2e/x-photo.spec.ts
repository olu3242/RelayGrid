import { expect, test } from "@playwright/test";
import { MAX_PHOTO_BYTES } from "@/domains/evidence/photo";
import { closePool, withService } from "@/server/db";
import { as, assignedOrder, U } from "./_orders";
import { largePng } from "./_photo";
import { settled } from "./_settled";

// Shrinking uses browser image decoding and file APIs, so it is checked in Firefox and WebKit (iPhone) as well. Chromium covers
// the same form in pilot.spec.ts, and the offline path in wave-d-offline.spec.ts.
test.afterAll(async () => { await closePool(); });

test("courier: an oversized photo is shrunk in the page and accepted as evidence", async ({ page, browserName }) => {
  test.skip(browserName === "chromium", "covered by pilot.spec.ts");
  const [courier, email] = browserName === "firefox" ? [U.courier, "eve@couriers.test"] : [U.courier2, "ezra@couriers.test"];
  const o = await assignedOrder(`X-PHOTO-${browserName}`, courier);
  await as(courier)(async (q) => {
    await q("select public.transition_order($1, 'arrived_pickup')", [o]);
    await q("select public.record_custody_event($1, 'pickup_scan', $2, null, null, '{\"barcode\":\"X\"}', null, null, now())", [o, `x-photo-${browserName}`]);
    for (const s of ["picked_up", "in_transit", "arrived_dropoff"]) await q("select public.transition_order($1, $2)", [o, s]);
  });
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await settled(page);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\//);
  await page.goto("/app/courier");
  const form = page.locator("form", { has: page.getByRole("button", { name: "Photo", exact: true }) }).first();
  await form.getByLabel("Delivery photo").setInputFiles({ name: "door.png", mimeType: "image/png", buffer: largePng() });
  await expect(form.getByRole("status")).toHaveText("Photo reduced for upload.", { timeout: 15_000 });
  await settled(page);
  await form.getByRole("button", { name: "Photo", exact: true }).click();
  await expect(page.locator('[data-flash="ok"][role="status"]')).toContainText("delivery photo recorded (sha256");
  const [e] = await withService(null, (q) => q<{ t: string; n: number }>("select content_type t, size_bytes::int n from public.evidence_objects where order_id = $1", [o]));
  expect(e!.t).toBe("image/jpeg");
  expect(e!.n).toBeLessThanOrEqual(MAX_PHOTO_BYTES);
});

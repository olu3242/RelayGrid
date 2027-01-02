import { writeFileSync } from "node:fs";
import path from "node:path";
import { chromium, expect, test, type Page } from "@playwright/test";
import { labelUrl } from "@/domains/labels/label";
import { qrCode } from "@/lib/qr";
import { closePool, withService } from "@/server/db";
import { raster } from "../_qr";
import { as, assignedOrder, readyOrder, U } from "./_orders";
import { largePng } from "./_photo";
import { settled } from "./_settled";

// Labels from the shop's printer to the door: printed, scanned with a (played) camera at pickup, scanned again at drop-off, wrong parcels refused.
test.afterAll(async () => { await closePool(); });

async function signIn(page: Page, email: string) {
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await settled(page);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\//);
}
const codeOf = async (o: string) => (await as(U.alamo)((q) => q<{ code: string }>("select code from public.issue_labels(array[$1]::uuid[])", [o])))[0]!.code;
/** Orders nobody carries must not end up on the routes of the suites that follow. */
const dropped = (o: string) => as(U.alamo)((q) => q("select public.transition_order($1, 'cancelled', 'test over')", [o]));
const scans = async (o: string) => (await withService(null, (q) => q<{ k: string }>("select kind || ' ' || (payload->>'package') k from public.custody_events where order_id = $1 and payload ? 'label' order by captured_at, kind", [o]))).map((x) => x.k);

test("a shop prints a label per parcel, each with both ends in pictures and words, and no phone number", async ({ page }) => {
  const o = await readyOrder("LABEL-PRINT", 3);
  await signIn(page, "dispatch@alamo-florist.test");
  await page.goto(`/app/orders/${o}`);
  await settled(page);
  await page.getByRole("button", { name: "Print label" }).click();
  await page.waitForURL(/\/app\/orders\/labels\?ids=/);
  const labels = page.locator("[data-label]");
  await expect(labels).toHaveCount(3);
  await expect(labels.nth(1)).toContainText("Parcel 2 of 3");
  await expect(labels.first().getByRole("heading")).toHaveText(["1. Pickup", "2. Drop-off"]);
  await expect(labels.first().locator("[data-stop-picture]")).toHaveCount(2);
  await expect(labels.first()).toContainText("6000 Broadway");
  await expect(labels.first()).not.toContainText("555");
  const pages = async () => ((await page.pdf({ preferCSSPageSize: true })).toString("latin1").match(/\/Type\s*\/Page\b/g) ?? []).length;
  expect(await pages()).toBe(1);                                                          // four fit on a sheet, and the menu is not printed
  await page.emulateMedia({ media: "print" });
  await expect(page.locator("aside")).toBeHidden();
  await page.emulateMedia({ media: null });
  await page.getByRole("link", { name: /Label printer/ }).click();
  await expect(page.getByText("Label printer, 4 × 6 in")).toHaveAttribute("aria-current", "true");
  expect(await pages()).toBe(3);
  await dropped(o);
});

test("the camera reads the label at pickup and again at drop-off; the order's history and pictures show both", async ({ baseURL }, info) => {
  const o = await assignedOrder("LABEL-CAMERA", U.courier, 8), code = await codeOf(o);
  // what the camera sees: the real label picture, as a video
  const W = 640, H = 480, { data } = raster(qrCode(labelUrl(baseURL!, code, 1)), 8, W, H), y = Buffer.alloc(W * H, 235);
  for (let i = 0; i < y.length; i++) if (!data[i * 4]) y[i] = 16;
  const film = path.join(info.outputDir, "label.y4m"); await import("node:fs/promises").then((f) => f.mkdir(info.outputDir, { recursive: true }));
  const frame = Buffer.concat([Buffer.from("FRAME\n"), y, Buffer.alloc((W * H) / 2, 128)]);
  writeFileSync(film, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420mpeg2\n`), frame, frame, frame]));
  const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${film}`] });
  try {
    const page = await (await browser.newContext({ baseURL, storageState: { cookies: [{ name: "rg_view", value: "all", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" }], origins: [] }, permissions: ["camera"] })).newPage();
    await signIn(page, "eve@couriers.test");
    await page.goto("/app/courier");
    await settled(page);
    await page.getByRole("button", { name: "Scan with the camera" }).click();
    const said = page.locator("[data-scan-result]");
    await expect(said).toHaveAttribute("data-scan-result", "good", { timeout: 20_000 });
    await expect(said).toContainText("Pickup: right parcel");
    await expect(said).toContainText("1 of 1 scanned");
    await expect(said.locator("[data-stop-picture=pickup]")).toBeVisible();
    await page.getByRole("button", { name: "Close camera" }).click();
    await expect.poll(() => scans(o)).toEqual(["pickup_scan 1"]);

    await as(U.courier)((q) => q("select public.transition_order($1, 'arrived_pickup')", [o]));
    await page.goto("/app/courier"); await settled(page);
    const photo = page.locator("form", { has: page.getByRole("button", { name: "Save pickup photo" }) }).filter({ has: page.locator(`input[value="${o}"]`) });
    await photo.getByLabel(/Pickup photo/).setInputFiles({ name: "counter.png", mimeType: "image/png", buffer: largePng(60, 40) });
    await photo.getByRole("button", { name: "Save pickup photo" }).click();
    await expect(page.locator('[data-flash="ok"][role="status"]')).toContainText("pickup photo recorded");
    await as(U.courier)(async (q) => { for (const s of ["picked_up", "in_transit", "arrived_dropoff"]) await q("select public.transition_order($1, $2)", [o, s]); });
    await page.goto("/app/courier"); await settled(page);
    await expect(page.getByRole("link", { name: /This is the parcel/ }).first()).toBeVisible();
    await page.getByRole("button", { name: "Scan with the camera" }).click();
    await expect(said).toContainText("Drop-off: right parcel", { timeout: 20_000 });
    await expect.poll(() => scans(o)).toEqual(["pickup_scan 1", "dropoff_scan 1"]);

    await page.context().clearCookies({ name: /^rg_(?!view$)/ });
    await signIn(page, "dispatch@alamo-florist.test");
    await page.goto(`/app/orders/${o}`);
    await expect(page.getByText("Scanned at pickup")).toBeVisible();
    await expect(page.getByText("Scanned at drop-off")).toBeVisible();
    await expect(page.locator("li", { has: page.getByAltText(/^Pickup photo/) }).locator("[data-stop-picture=pickup]")).toBeVisible();
  } finally { await browser.close(); }
});

test("a parcel of somebody else, a strange code and a second scan are each answered plainly, also without signal; typing works without the camera", async ({ page, context }) => {
  const o = await assignedOrder("LABEL-TYPED", U.courier2, 6, 2), code = await codeOf(o), theirs = await readyOrder("LABEL-OTHER"), other = await codeOf(theirs);
  await signIn(page, "ezra@couriers.test");
  await page.goto(`/app/courier?scan=${code}-1`);                                         // the phone's own camera app opens this address
  await settled(page);
  const box = page.getByLabel("Or type the code"), check = page.getByRole("button", { name: "Check" }), said = page.locator("[data-scan-result]");
  await expect(box).toHaveValue(`${code}-1`);
  await check.click();
  await expect(said).toContainText("Pickup: right parcel"); await expect(said).toContainText("1 of 2 scanned");
  await expect.poll(() => scans(o)).toEqual(["pickup_scan 1"]);
  await box.fill(`${code}-1`); await check.click();
  await expect(said).toContainText("already scanned");
  await box.fill(`${other}-1`); await check.click();
  await expect(said).toContainText("Not on your route"); await expect(said).toContainText("leave it where it is");
  await box.fill("5901234123457"); await check.click();
  await expect(said).toContainText("not one of our labels");

  await context.setOffline(true);
  await box.fill(`${other}-1`); await check.click();
  await expect(said).toContainText("Leave this parcel where it is.");
  await box.fill(`${code.toLowerCase()}-2`); await check.click();
  await expect(said).toContainText("2 of 2 scanned");
  expect(await scans(o)).toEqual(["pickup_scan 1"]);
  await context.setOffline(false);
  await expect.poll(() => scans(o), { timeout: 15_000 }).toEqual(["pickup_scan 1", "pickup_scan 2"]);
  await dropped(theirs);
});

test("without scripts the typed code still works", async ({ browser, baseURL }) => {
  const o = await assignedOrder("LABEL-PLAIN", U.courier2, 7), code = await codeOf(o);
  const signedIn = await browser.newContext({ baseURL }), p = await signedIn.newPage();
  await signIn(p, "ezra@couriers.test");
  const plain = await browser.newContext({ baseURL, javaScriptEnabled: false, storageState: await signedIn.storageState() }), page = await plain.newPage();
  await page.goto(`/app/courier?scan=${code}-1`);
  await page.getByRole("button", { name: "Check" }).click();
  await expect(page.locator('[data-flash="ok"]').first()).toContainText("Pickup scan recorded for LABEL-PLAIN: 1 of 1.");
  expect(await scans(o)).toEqual(["pickup_scan 1"]);
  await plain.close(); await signedIn.close();
});

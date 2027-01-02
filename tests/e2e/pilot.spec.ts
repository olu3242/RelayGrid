import { readFileSync } from "node:fs";
import { test, expect, type Page } from "@playwright/test";
import { MAX_PHOTO_BYTES } from "@/domains/evidence/photo";
import { closePool } from "@/server/db";
import { as } from "./_orders";
import { largePng } from "./_photo";

// End-to-end pilot day through the real UI against a seeded local database (synthetic data only).
test.describe.configure({ mode: "serial" });

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

async function signIn(page: Page, email: string) {
  await page.context().clearCookies({ name: /^rg_(?!view$)/ });
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\//);
}
// Scoped to the app's flash element: Next's route announcer also carries role="alert".
const flash = (page: Page) => page.locator('[data-flash="ok"][role="status"]');
const alert = (page: Page) => page.locator('[data-flash="error"][role="alert"]');

test.afterAll(async () => { await closePool(); });

test("landing: fits every screen, with a navbar, a menu on small ones and nothing left hidden by the scroll motion", async ({ page }) => {
  await page.goto("/");
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `sideways scroll at ${width}`).toBe(0);
    const bar = page.getByRole("navigation", { name: "Main" }), menu = page.locator("summary", { hasText: "Menu" });
    if (width >= 1100) { await expect(bar).toBeVisible(); await expect(menu).toBeHidden(); continue; }
    await expect(bar).toBeHidden(); await menu.click();
    const links = page.getByRole("navigation", { name: "Menu" });
    for (const name of ["How it works", "Photo proof", "For merchants", "Coverage", "FAQ", "Sign in"]) expect((await links.getByRole("link", { name }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await links.getByRole("link", { name: "FAQ" }).click(); await expect(links).toBeHidden(); await expect(page.getByRole("heading", { name: "Common questions" })).toBeInViewport();
    await menu.click(); await page.keyboard.press("Escape"); await expect(links).toBeHidden();
  }
  const waiting = page.locator(".zwait");
  await page.reload(); await expect(waiting).not.toHaveCount(0);
  for (const h of await page.locator("[data-reveal]").all()) await h.scrollIntoViewIfNeeded();
  await expect(waiting).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: "reduce" }); await page.reload(); await expect(page.getByRole("contentinfo")).toBeVisible(); await expect(waiting).toHaveCount(0);
});

test("landing: live coverage check and consent-gated interest capture", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Local delivery");
  await page.getByLabel("ZIP code").fill("78210");
  await page.getByRole("button", { name: "Check" }).click();
  await expect(flash(page)).toContainText("inside our San Antonio Central pilot area");
  await page.getByLabel("ZIP code").fill("78249");
  await page.getByRole("button", { name: "Check" }).click();
  await expect(flash(page)).toContainText("outside the current pilot area");
  const form = page.locator("#interest form");
  await form.getByLabel("Business name").fill("Southtown Books");
  await form.getByLabel("Email").fill("owner@southtownbooks.test");
  await form.getByLabel(/I agree to be contacted/).check();
  await form.getByRole("button", { name: /Request a pilot conversation/ }).click();
  await expect(flash(page)).toContainText("we received your details");
});

test("unauthenticated users are sent to sign-in; merchants cannot open HQ", async ({ page }) => {
  await page.context().clearCookies({ name: /^rg_(?!view$)/ });
  await page.goto("/app/hq");
  await expect(page).toHaveURL(/\/signin/);
  await signIn(page, "dispatch@alamo-florist.test");
  await page.goto("/app/hq");
  await expect(page.getByText("This workspace is not available to you")).toBeVisible();
});

test("G01 through the UI: merchant → ops → courier → finance → HQ → tracking", async ({ page }) => {
  // merchant creates and books
  await signIn(page, "dispatch@alamo-florist.test");
  await expect(page).toHaveURL(/\/app\/merchant/);
  const f = page.locator("form", { has: page.getByRole("button", { name: "Create & quote" }) });
  await f.getByLabel("Reference").fill("E2E-001");
  await f.getByLabel("Pickup address").fill("1100 S Alamo St, San Antonio, TX");
  await f.getByLabel("Pickup ZIP").fill("78210");
  await f.getByLabel("Lat").nth(0).fill("29.4106"); await f.getByLabel("Lng").nth(0).fill("-98.4936");
  await f.getByLabel("Drop-off address").fill("6000 Broadway, San Antonio, TX");
  await f.getByLabel("Drop-off ZIP").fill("78209");
  await f.getByLabel("Lat").nth(1).fill("29.476"); await f.getByLabel("Lng").nth(1).fill("-98.4651");
  await f.getByLabel("Recipient", { exact: true }).fill("Rosa M");
  await f.getByLabel("Recipient phone").fill("+1 210 555 0142");
  await f.getByRole("button", { name: "Create & quote" }).click();
  await expect(flash(page)).toContainText(/quoted at \$\d+\.\d\d/);
  const row = page.locator("tr", { hasText: "E2E-001" });
  await row.getByRole("button", { name: "Confirm" }).click();
  await expect(flash(page)).toContainText("confirmed");
  await page.locator("tr", { hasText: "E2E-001" }).getByRole("button", { name: "Mark ready" }).click();
  await expect(flash(page)).toContainText("ready for pickup");

  // operations plans and offers
  await signIn(page, "ops@relaygrid.test");
  await page.goto("/app/ops");
  await page.getByRole("button", { name: "Plan routes" }).click();
  await expect(flash(page)).toContainText("Planned 1 route(s) covering 1 order(s)");
  // B75: the routing basis is disclosed (quality, band, source, time) before an offer is made
  await expect(page.getByLabel("Routing confidence").first()).toContainText(/APPROXIMATE ±25%/);
  await expect(page.getByLabel("Routing confidence").first()).toContainText("approx");
  await page.getByRole("button", { name: /^Offer$/ }).first().click();
  await expect(flash(page)).toContainText(/Offered to \d courier\(s\)/);

  // courier accepts and delivers with evidence
  await signIn(page, "eve@couriers.test");
  await page.goto("/app/courier");
  await expect(page.getByText("guaranteed + tips")).toBeVisible();
  // B74: every cost component is disclosed separately before acceptance
  const breakdown = page.getByLabel("Offer cost breakdown").first();
  for (const k of ["Loaded", "Empty between stops", "Return (counted)", "Merchant wait", "Service", "Vehicle cost"]) await expect(breakdown.getByText(k, { exact: true })).toBeVisible();
  await expect(breakdown).toContainText("/working h incl. return");
  await page.getByRole("button", { name: "Accept" }).first().click();
  await expect(flash(page)).toContainText("Route accepted");
  // B74: true earnings are read back from the database after acceptance (engaged, working, available hours)
  await expect(page.getByText("Net / working h")).toBeVisible();
  await expect(page.getByText(/1 route\(s\) · guaranteed \$/)).toBeVisible();
  const step = async (name: string) => { await page.getByRole("button", { name, exact: true }).click(); await expect(flash(page)).toContainText(`Marked ${name}.`); };
  await step("arrived pickup");
  const pickup = page.locator("form", { has: page.getByRole("button", { name: "Save pickup photo" }) });
  await pickup.getByLabel("Pickup photo").setInputFiles({ name: "counter.png", mimeType: "image/png", buffer: PNG });
  await pickup.getByRole("button", { name: "Save pickup photo" }).click();
  await expect(flash(page)).toContainText("pickup photo recorded (sha256");
  await page.getByPlaceholder("scan / reference").fill("E2E-001");
  await page.getByRole("button", { name: "Scan" }).click();
  await expect(flash(page)).toContainText("pickup scan recorded");
  await step("picked up"); await step("in transit"); await step("arrived dropoff");
  await page.getByRole("button", { name: "delivered", exact: true }).click();
  await expect(alert(page)).toContainText("missing delivery photo");
  const photoForm = page.locator("form", { has: page.getByRole("button", { name: "Photo", exact: true }) });
  // a phone-sized photo: over the limit, so the page shrinks it before the form can be sent
  await photoForm.locator('input[type="file"]').setInputFiles({ name: "door.png", mimeType: "image/png", buffer: largePng() });
  await expect(photoForm.getByRole("status")).toHaveText("Photo reduced for upload.");
  const sent = await photoForm.locator('input[type="file"]').evaluate((i: HTMLInputElement) => ({ type: i.files![0]!.type, size: i.files![0]!.size, valid: i.checkValidity() }));
  expect(sent).toMatchObject({ type: "image/jpeg", valid: true });
  expect(sent.size).toBeLessThanOrEqual(MAX_PHOTO_BYTES);
  await photoForm.getByRole("button", { name: "Photo", exact: true }).click();
  await expect(flash(page)).toContainText("delivery photo recorded (sha256");
  await step("delivered");

  // finance settles; ledger balanced
  await signIn(page, "finance@relaygrid.test");
  await page.goto("/app/finance");
  await page.locator("tr", { hasText: "E2E-001" }).getByRole("button", { name: "Settle" }).click();
  await expect(flash(page)).toContainText("settled");
  await expect(page.getByText("balanced", { exact: true })).toBeVisible();

  // founder command center reflects it
  await signIn(page, "hq@relaygrid.test");
  await expect(page).toHaveURL(/\/app\/hq/);
  await expect(page.getByText("Delivered", { exact: true }).first().locator("..")).toContainText("1");

  // merchant issues a tracking link; recipient leaves feedback anonymously
  await signIn(page, "dispatch@alamo-florist.test");
  await page.locator("tr", { hasText: "E2E-001" }).getByRole("link", { name: "E2E-001" }).click();
  for (const name of ["Pickup photo", "Delivery photo"]) {
    const shot = page.getByRole("img", { name: new RegExp(`^${name}`) }); await shot.scrollIntoViewIfNeeded();
    await expect.poll(() => shot.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  }
  await page.goto("/app/merchant");
  await page.locator("tr", { hasText: "E2E-001" }).getByRole("button", { name: "Tracking link" }).click();
  const link = /\/track\/[0-9a-f]{48}/.exec((await flash(page).textContent()) ?? "")![0];
  await page.context().clearCookies({ name: /^rg_(?!view$)/ });
  await page.goto(link);
  await expect(page.getByRole("heading", { name: /Delivery from Alamo Florist/ })).toBeVisible();
  await expect(page.locator("main")).not.toContainText("Rosa");
  // the recipient sees the door photo only once the switch is on, and never the one from the shop
  const door = page.getByRole("img", { name: "Your parcel at the door" }), share = (on: boolean) => as("00000000-0000-0000-0000-0000000000f1")((q) => q("select public.set_switch('tracking_photo', $1, 'end-to-end test')", [on]));
  await expect(door).toHaveCount(0); expect((await page.request.get(`${link}/photo`)).status()).toBe(404);
  await share(true); await page.reload();
  await expect.poll(() => door.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(1);      // the pickup photo is 1 pixel wide
  expect((await page.request.get(`/track/${"0".repeat(48)}/photo`)).status()).toBe(404);
  await share(false); expect((await page.request.get(`${link}/photo`)).status()).toBe(404);
  await page.getByRole("button", { name: "Send feedback" }).click();
  await expect(flash(page)).toContainText("Thank you");
});

test("governance pages render live records", async ({ page }) => {
  await signIn(page, "hq@relaygrid.test");
  for (const [path, text] of [["/app/simulator", "Monthly result"], ["/app/agents", "Roster & kill switches"], ["/app/crm", "Southtown Books"], ["/app/readiness", "R30"], ["/app/network", "Service coverage"], ["/app/economics", "Reconciliation of reported results"], ["/app/hq", "Daily briefing"]] as const) {
    await page.goto(path);
    await expect(page.getByText(text).first()).toBeVisible();
  }
  const csv = await page.request.get("/app/economics/export?kind=models");
  expect(csv.status()).toBe(200);
  const body = await csv.text();
  expect(body.split("\n")[0]).toContain("SIMULATED");
  expect(body).toContain("founderEconomicIncomeCents");

  // B76: the dashboard shows the same minimum sustainable configuration as the generated report (one engine, one input set)
  const report = JSON.parse(readFileSync("docs/execution/evidence/founder-sustainability.json", "utf8")) as {
    sensitivity_matrix: { targetCents: number; drivingBudgetHoursPerWeek: number; reachable: boolean; minimum: { daily: number; merchants: number; operatingDays: number } | null }[] };
  const cell = report.sensitivity_matrix.find((x) => x.targetCents === 650000 && x.drivingBudgetHoursPerWeek === 20)!;
  await page.goto("/app/economics");
  const table = page.getByRole("region", { name: "Table: Minimum sustainable configuration" });
  const row = table.getByRole("row").filter({ hasText: "$6,500.00/mo" });
  await expect(row).toContainText(cell.reachable ? `${cell.minimum!.daily}/day · ${cell.minimum!.merchants} merchants · ${cell.minimum!.operatingDays} days` : "not sustainable");
  await expect(page.getByRole("region", { name: "Table: Founder driving scenarios" }).getByRole("row")).toHaveCount(7);
  await expect(page.getByRole("region", { name: "Table: What closes the $6,500 gap" })).toContainText("price");
});

import { test, expect, type Page } from "@playwright/test";

/**
 * B72: fleet registry and driver lifecycle, HQ verification and activation, merchant member management and finance
 * adjustments/reversals, each driven through the persona UI and read back from a page. Runs after workspace-controls.spec.ts
 * (alphabetical, one worker): that spec leaves owner@pearl-bakery.test as a viewer of Alamo Florist. Synthetic data only;
 * every state it changes for seeded users is restored before the journey ends (later specs rely on them).
 */
test.describe.configure({ mode: "serial" });

async function signIn(page: Page, email: string) {
  await page.context().clearCookies();
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\//);
}
const flash = (page: Page) => page.locator('[data-flash="ok"][role="status"]');
const alert = (page: Page) => page.locator('[data-flash="error"][role="alert"]');
const section = (page: Page, name: string) => page.locator("section", { has: page.getByRole("heading", { name, exact: true }) });
const ALAMO = "10000000-0000-0000-0000-00000000000a";

test("fleet owner registers a vehicle, assigns it to a driver and sends it to maintenance", async ({ page }) => {
  await signIn(page, "owner@mission-fleet.test");
  await page.goto("/app/fleet");
  const vehicles = section(page, "Vehicles");
  await vehicles.getByLabel("Label").fill("E2E SUV");
  await vehicles.getByRole("combobox", { name: "Type", exact: true }).selectOption("suv");
  await vehicles.getByLabel("Parcels").fill("20");
  await vehicles.getByLabel("Max weight (lb)").fill("132");
  await vehicles.getByLabel("Plate (last 2–4)").fill("x9z");
  await vehicles.getByRole("button", { name: "Register vehicle" }).click();
  await expect(flash(page)).toContainText("Vehicle saved");
  const vrow = () => section(page, "Vehicles").locator("tr", { hasText: "E2E SUV" });
  const row = vrow();
  await expect(row).toContainText("…X9Z");
  await expect(row).toContainText("active");

  // duplicate labels are refused by the database, and the error is shown
  await vehicles.getByLabel("Label").fill("E2E SUV");
  await vehicles.getByRole("button", { name: "Register vehicle" }).click();
  await expect(alert(page)).toBeVisible();

  await row.getByLabel("Driver for E2E SUV").selectOption({ label: "ezra" });
  await row.getByRole("button", { name: "Assign" }).click();
  await expect(flash(page)).toContainText("Vehicle assigned");
  await expect(vrow()).toContainText("ezra");
  await expect(section(page, "Drivers").locator("tr", { hasText: "ezra" })).toContainText("E2E SUV");

  const r2 = vrow();
  await r2.getByLabel("Status for E2E SUV").selectOption("maintenance");
  await r2.getByLabel("Reason for E2E SUV").fill("tyre rotation");
  await r2.getByRole("button", { name: "Change" }).click();
  await expect(flash(page)).toContainText("its driver was released");
  await expect(vrow()).toContainText("maintenance");
  await expect(section(page, "Drivers").locator("tr", { hasText: "ezra" })).not.toContainText("E2E SUV");
});

test("fleet pauses a driver; HQ sees them in the queue, records a manual review and reactivates them", async ({ page }) => {
  await signIn(page, "owner@mission-fleet.test");
  await page.goto("/app/fleet");
  const driver = section(page, "Drivers").locator("tr", { hasText: "ezra" });
  await driver.getByLabel("New status for ezra").selectOption("inactive");
  await driver.getByLabel("Reason for ezra").fill("on leave this week");
  await driver.getByRole("button", { name: "Set" }).click();
  await expect(flash(page)).toContainText("Driver inactive");
  await expect(section(page, "Drivers").locator("tr", { hasText: "ezra" })).toContainText("inactive");
  // a fleet cannot reactivate: the control is not offered for inactive drivers
  await expect(section(page, "Drivers").locator("tr", { hasText: "ezra" }).getByRole("button", { name: "Set" })).toHaveCount(0);

  await signIn(page, "hq@relaygrid.test");
  await page.goto("/app/hq");
  const q = section(page, "Verification queue").locator("tr", { hasText: "ezra" });
  await expect(q).toContainText("inactive");
  const next = new Date(Date.now() + 200 * 86400_000).toISOString().slice(0, 10);
  await q.getByLabel("Verification expires for ezra").fill(next);
  await q.getByRole("button", { name: "Record review" }).click();
  await expect(flash(page)).toContainText("Verification recorded (manual review)");
  const q2 = section(page, "Verification queue").locator("tr", { hasText: "ezra" });
  await q2.getByLabel("Status for ezra").selectOption("active");
  await q2.getByLabel("Status reason for ezra").fill("back from leave");
  await q2.getByRole("button", { name: "Set" }).click();
  await expect(flash(page)).toContainText("Courier activated");
  await expect(section(page, "Verification queue").locator("tr", { hasText: "ezra" })).toHaveCount(0);

  await signIn(page, "owner@mission-fleet.test");
  await page.goto("/app/fleet");
  await expect(section(page, "Drivers").locator("tr", { hasText: "ezra" })).toContainText("active");
});

test("HQ creates a partner organization and records its verification", async ({ page }) => {
  await signIn(page, "hq@relaygrid.test");
  await page.goto("/app/hq");
  const card = section(page, "Verification queue");
  await card.getByText("Create partner organization").click();
  await card.getByLabel("Organization name").fill("E2E Partner Cafe");
  await card.getByRole("combobox", { name: "Kind", exact: true }).selectOption("merchant");
  await card.getByLabel("Owner email").fill("owner@e2e-partner.test");
  await card.getByRole("button", { name: "Create organization" }).click();
  await expect(flash(page)).toContainText("Organization created (unverified)");
  const row = section(page, "Verification queue").locator("tr", { hasText: "E2E Partner Cafe" });
  await expect(row).toContainText("unverified");
  await row.getByLabel("Verification note for E2E Partner Cafe").fill("business registration checked against state record");
  await row.getByRole("button", { name: "Record" }).click();
  await expect(flash(page)).toContainText("Organization verified");
  await expect(section(page, "Verification queue").locator("tr", { hasText: "E2E Partner Cafe" })).toHaveCount(0);
});

test("merchant owner changes a member's role, cannot demote the last owner, and removes a member", async ({ page }) => {
  await signIn(page, "owner@alamo-florist.test");
  await page.goto(`/app/merchant?org=${ALAMO}`);
  const team = section(page, "Team");
  const pearl = team.locator("tr", { hasText: "owner@pearl-bakery.test" }).filter({ has: page.getByRole("button", { name: "Save role" }) });
  await expect(pearl).toContainText("viewer");
  await pearl.getByLabel("Role for owner@pearl-bakery.test").selectOption("finance");
  await pearl.getByRole("button", { name: "Save role" }).click();
  await expect(flash(page)).toContainText("Role changed to finance");

  const me = section(page, "Team").locator("tr", { hasText: "owner@alamo-florist.test" }).filter({ has: page.getByRole("button", { name: "Save role" }) });
  await me.getByLabel("Role for owner@alamo-florist.test").selectOption("admin");
  await me.getByRole("button", { name: "Save role" }).click();
  await expect(alert(page)).toContainText("owner");

  const pearl2 = section(page, "Team").locator("tr", { hasText: "owner@pearl-bakery.test" }).filter({ has: page.getByRole("button", { name: "Remove" }) });
  await expect(pearl2).toContainText("finance");
  await pearl2.getByRole("button", { name: "Remove" }).click();
  await expect(flash(page)).toContainText("Member removed");
  await expect(section(page, "Team").locator("tr", { hasText: "owner@pearl-bakery.test" }).filter({ has: page.getByRole("button", { name: "Remove" }) })).toHaveCount(0);

  // the removed member no longer has the workspace
  await signIn(page, "owner@pearl-bakery.test");
  await page.goto(`/app/merchant?org=${ALAMO}`);
  await expect(page.getByRole("heading", { level: 1 })).not.toHaveText("Alamo Florist");
});

test("finance posts a balanced adjustment and reverses it", async ({ page }) => {
  await signIn(page, "finance@relaygrid.test");
  await page.goto("/app/finance");
  const adj = section(page, "Manual adjustment");
  await adj.getByRole("combobox", { name: "Debit" }).selectOption("2400");
  await adj.getByRole("combobox", { name: "Credit" }).selectOption("1000");
  await adj.getByLabel("Amount ($)").fill("2.50");
  await adj.getByLabel("Memo").fill("E2E dispute reserve correction");
  await adj.getByRole("button", { name: "Post adjustment" }).click();
  await expect(flash(page)).toContainText("Adjustment posted");
  await expect(section(page, "Trial balance")).toContainText("balanced");
  const row = page.locator("tr", { hasText: "E2E dispute reserve correction" });
  await expect(row).toContainText("$2.50");
  await row.getByPlaceholder("reason").fill("posted to the wrong account");
  await row.getByRole("button", { name: "Reverse" }).click();
  await expect(flash(page)).toContainText("Entry reversed");
  await expect(page.locator("tr", { hasText: "E2E dispute reserve correction" })).toContainText("reversed");
  await expect(page.locator("tr", { hasText: "posted to the wrong account" })).toContainText("reversal");
  await expect(section(page, "Trial balance")).toContainText("balanced");

  // same account on both sides is refused before posting
  await section(page, "Manual adjustment").getByRole("combobox", { name: "Debit" }).selectOption("1000");
  await section(page, "Manual adjustment").getByRole("combobox", { name: "Credit" }).selectOption("1000");
  await section(page, "Manual adjustment").getByLabel("Amount ($)").fill("1");
  await section(page, "Manual adjustment").getByLabel("Memo").fill("should not post");
  await section(page, "Manual adjustment").getByRole("button", { name: "Post adjustment" }).click();
  await expect(alert(page)).toContainText("must differ");
});

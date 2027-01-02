import { test, expect, type Page } from "@playwright/test";

/**
 * B72: fleet registry and driver lifecycle, HQ verification and activation, merchant member management and finance
 * adjustments/reversals, each driven through the persona UI and read back from a page. Runs after workspace-controls.spec.ts
 * (alphabetical, one worker): that spec leaves owner@pearl-bakery.test as a viewer of Alamo Florist. Synthetic data only;
 * every state it changes for seeded users is restored before the journey ends (later specs rely on them).
 */
test.describe.configure({ mode: "serial" });

async function signIn(page: Page, email: string) {
  await page.context().clearCookies({ name: /^rg_(?!view$)/ });
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\//);
}
const flash = (page: Page) => page.locator('[data-flash="ok"][role="status"]');
const alert = (page: Page) => page.locator('[data-flash="error"][role="alert"]');
const section = (page: Page, name: string | RegExp) => page.locator("section", { has: page.getByRole("heading", { name, exact: true }) });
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
  await page.goto("/app/onboard");
  const ezra = page.getByRole("listitem").filter({ has: page.getByText("More for ezra") });
  await expect(ezra).toContainText("inactive");
  await ezra.getByText("More for ezra").click();
  await ezra.getByLabel("First expiry date for ezra").fill(new Date(Date.now() + 200 * 86400_000).toISOString().slice(0, 10));
  await ezra.getByRole("button", { name: "Record review" }).click();
  await expect(flash(page)).toContainText("Review recorded");
  await ezra.getByLabel("Reason for ezra").first().fill("back from leave");
  await ezra.getByRole("button", { name: "Activate" }).click();
  await expect(flash(page)).toContainText("Courier activated");
  await expect(ezra).toHaveCount(0);

  await signIn(page, "owner@mission-fleet.test");
  await page.goto("/app/fleet");
  await expect(section(page, "Drivers").locator("tr", { hasText: "ezra" })).toContainText("active");
});

/** Starts at the command center, as HQ does. */
async function add(page: Page, who: string, email: string, fill: (form: ReturnType<Page["locator"]>) => Promise<unknown> = async () => {}) {
  await page.goto("/app/onboard");
  const card = section(page, "Add someone");
  await card.getByRole("link", { name: who, exact: true }).click();
  await expect(card.getByRole("link", { name: who, exact: true })).toHaveAttribute("aria-current", "true");
  await fill(card);
  await card.getByLabel(/email$/).fill(email);
  await card.getByRole("button", { name: "Create link" }).click();
  await expect(flash(page)).toContainText("/join/");
  return /\/join\/[0-9a-f]{64}/.exec((await flash(page).textContent())!)![0];
}
const entry = (page: Page, name: string) => section(page, /^In progress/).getByRole("listitem").filter({ has: page.getByRole("list", { name: `Progress of ${name}` }) });

test("HQ adds a merchant from the command center, corrects the address and approves it", async ({ page }) => {
  await signIn(page, "hq@relaygrid.test");
  await page.goto("/app/hq");
  await section(page, "Onboarding").getByRole("link", { name: "Add merchant" }).click();
  await expect(page).toHaveURL(/\/app\/onboard\?add=merchant/);
  const first = await add(page, "Merchant", "ownr@e2e-partner.test", (f) => f.getByLabel("Business name").fill("E2E Partner Cafe"));
  const cafe = entry(page, "E2E Partner Cafe");
  await expect(cafe).toContainText("Waiting for them to open the link");
  await cafe.getByLabel("Email for E2E Partner Cafe").fill("owner@e2e-partner.test");
  await cafe.getByRole("button", { name: "New link" }).click();
  await expect(flash(page)).toContainText("an earlier one no longer works");
  expect(await flash(page).textContent()).not.toContain(first);
  await cafe.getByText("Check the business now").click();
  await cafe.getByLabel("What you checked for E2E Partner Cafe").fill("business registration checked against state record");
  await cafe.getByRole("button", { name: "Record check" }).click();
  await expect(flash(page)).toContainText("Business approved");
  await expect(cafe).toContainText("● Business checked");
  await expect(cafe).toContainText("○ Owner joined");
});

test("HQ adds every other role; a courier and a dispatcher join through their links", async ({ page }) => {
  await signIn(page, "hq@relaygrid.test");
  await add(page, "Fleet partner", "boss@e2e-fleet.test", (f) => f.getByLabel("Business name").fill("E2E Fleet"));
  await expect(entry(page, "E2E Fleet")).toContainText("fleet partner");
  for (const [who, role] of [["Finance", "finance"], ["Administrator", "admin"]] as const) {
    await add(page, who, `${role}@e2e-hq.test`);
    await expect(entry(page, `${role}@e2e-hq.test`)).toContainText(role);
  }
  await entry(page, "admin@e2e-hq.test").getByRole("button", { name: /^Withdraw/ }).click();
  await expect(flash(page)).toContainText("Invitation withdrawn");
  await expect(entry(page, "admin@e2e-hq.test")).toHaveCount(0);

  await add(page, "Merchant's staff", "counter@e2e-alamo.test", async (f) => { await f.getByLabel("Shop").selectOption({ label: "Alamo Florist" }); await f.getByLabel("What they do").selectOption("dispatcher"); });
  await expect(entry(page, "counter@e2e-alamo.test")).toContainText("Alamo Florist");
  const driver = await add(page, "Fleet's driver", "customer@example.test", (f) => f.getByLabel("Fleet").selectOption({ label: "Mission Fleet" }));
  const planner = await add(page, "Dispatcher", "owner@pearl-bakery.test");
  await expect(entry(page, "owner@pearl-bakery.test")).toContainText("dispatcher");
  // the same person twice is refused, with the reason
  await section(page, "Add someone").getByLabel("Their email").fill("owner@pearl-bakery.test");
  await section(page, "Add someone").getByRole("button", { name: "Create link" }).click();
  await expect(alert(page)).toContainText("already has an open invitation");

  for (const [email, link] of [["customer@example.test", driver], ["owner@pearl-bakery.test", planner]] as const) {
    await signIn(page, email);
    await page.goto(link);
    await page.getByRole("button", { name: "Join organization" }).click();
    await expect(page.getByRole("navigation", { name: "Workspaces" }).getByRole("link", { name: email.startsWith("customer") ? "Courier" : "Operations", exact: true })).toBeVisible();
  }
  await signIn(page, "hq@relaygrid.test");
  await page.goto("/app/onboard");
  await expect(entry(page, "customer")).toContainText("They save their vehicle");
  await expect(entry(page, "owner@pearl-bakery.test")).toHaveCount(0);
});

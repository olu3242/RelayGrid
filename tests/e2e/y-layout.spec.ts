import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

/** Less on each page: what starts folded, what stays open because it waits on someone, and that each persona has its colour next to its name. */
test.use({ storageState: { cookies: [], origins: [] }, viewport: { width: 1280, height: 900 } });
async function signIn(page: Page, email: string) {
  await page.context().clearCookies(); await page.goto("/signin"); await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click(); await page.waitForURL(/\/app\/[a-z]/); await page.waitForLoadState("networkidle");
}
const card = (page: Page, name: string) => page.locator("section.card", { has: page.getByRole("heading", { name, exact: true }) });
const menu = (page: Page) => page.getByRole("navigation", { name: "Workspaces" });

test("cards fold, stay as the person left them after a form, and one choice opens everything", async ({ page }) => {
  await signIn(page, "finance@relaygrid.test");
  const costs = card(page, "Fixed costs (founder economics)"), label = costs.locator("form label").first();
  await expect(card(page, "Delivered, awaiting settlement")).toContainText("Nothing to settle.");
  await expect(label).toBeHidden();
  await costs.locator("summary").focus(); await page.keyboard.press("Enter"); await expect(label).toBeVisible();          // the keyboard opens it
  await costs.getByRole("textbox").first().fill("Phone line"); await costs.locator('input[type="number"]').fill("20");
  await costs.getByRole("button").last().click(); await expect(page.locator("[data-flash=ok]")).toContainText("Fixed cost saved");
  await expect(label).toBeVisible(); await expect(costs).toContainText("Phone line");                                    // the page was rebuilt; the card is still open
  await costs.locator("summary").click(); await expect(label).toBeHidden(); await page.reload(); await expect(label).toBeHidden();

  await page.getByText("My account").click(); await page.getByRole("button", { name: "Show everything on each page" }).click();
  await expect(label).toBeVisible(); await expect(menu(page).getByRole("link", { name: "Orders" })).toBeVisible();
  await page.getByText("My account").click(); await page.getByRole("button", { name: "Show less on each page" }).click(); await expect(label).toBeHidden();
});

test("the menu opens group by group, and on a phone behind one button", async ({ page }) => {
  await signIn(page, "hq@relaygrid.test"); await page.goto("/app/hq");
  await expect(menu(page).getByRole("link", { name: "Command center" })).toBeVisible(); await expect(menu(page).getByRole("link", { name: "Finance" })).toBeHidden();
  await menu(page).getByText("Money", { exact: true }).click(); await menu(page).getByRole("link", { name: "Finance" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Finance" })).toBeVisible(); await expect(menu(page).getByRole("link", { name: "Finance" })).toHaveAttribute("aria-current", "page");

  await page.getByText("My account").click(); await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await page.keyboard.press("Escape"); await expect(page.getByRole("button", { name: "Sign out" })).toBeHidden();

  await page.setViewportSize({ width: 390, height: 844 }); await page.goto("/app/hq");
  await expect(menu(page)).toBeHidden(); const button = page.getByRole("button", { name: "Menu, now on Command center" });
  await button.click(); await expect(button).toHaveAttribute("aria-expanded", "true"); await expect(page.getByText("Head office", { exact: true })).toBeVisible();
  await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)));
  const bad = (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.filter((v) => ["serious", "critical"].includes(v.impact ?? ""));
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 160)).join(" | ")}`)).toEqual([]);
  await menu(page).getByText("Deliveries", { exact: true }).click(); await menu(page).getByRole("link", { name: "Operations" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Operations" })).toBeVisible(); await expect(menu(page)).toBeHidden();
});

test("what waits on a person is never folded, and a row of cards can be stepped through", async ({ page }) => {
  await signIn(page, "hq@relaygrid.test"); await page.setViewportSize({ width: 390, height: 844 }); await page.goto("/app/hq");
  const row = page.getByRole("group", { name: "Interventions" }), next = row.getByRole("button", { name: "Next: Interventions" });
  await expect(row.getByRole("button", { name: "Acknowledge" }).first()).toBeVisible();
  await expect(row.getByText(/^1 of \d+$/)).toBeVisible(); await next.click(); await expect(row.getByText(/^2 of \d+$/)).toBeVisible();
  await row.getByRole("button", { name: "Previous: Interventions" }).click(); await expect(row.getByText(/^1 of \d+$/)).toBeVisible();
});

test("each persona has its own colour, always next to its name", async ({ page }) => {
  const seen = new Map<string, string>();
  for (const [email, name] of [["hq@relaygrid.test", "Head office"], ["ops@relaygrid.test", "Operations"], ["finance@relaygrid.test", "Finance"], ["dispatch@alamo-florist.test", "Merchant"],
    ["ezra@couriers.test", "Courier"], ["owner@mission-fleet.test", "Fleet partner"], ["customer@example.test", "Customer"]] as const) {
    await signIn(page, email); if (name === "Customer") await page.goto("/app/customer");
    const chip = page.locator("aside p", { hasText: name }); await expect(chip, name).toBeVisible();
    seen.set(await chip.evaluate((e) => getComputedStyle(e).color), name);
  }
  expect(seen.size).toBe(7);
});

test("without scripts the phone menu and every card still open", async ({ browser, page }) => {
  await signIn(page, "finance@relaygrid.test");
  const plain = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 390, height: 844 }, storageState: await page.context().storageState() }), p = await plain.newPage();
  await p.goto("/app/finance"); await expect(menu(p).getByRole("link", { name: "Finance" })).toBeVisible();
  const costs = card(p, "Fixed costs (founder economics)"); await costs.locator("summary").click(); await expect(costs.locator("form label").first()).toBeVisible();
  await plain.close();
});

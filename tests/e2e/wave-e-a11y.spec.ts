import { test, expect, type Page } from "@playwright/test";

async function signIn(page: Page, email: string) {
  await page.context().clearCookies({ name: /^rg_(?!view$)/ });
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\/[a-z]/);
  await page.waitForLoadState("networkidle");
}
type NextWindow = { next: { router: { push: (h: string) => void } } };

// B48 defect regression: the workspace guard must hold on client-side (soft) navigation, not only on full page loads.
test("B48: a customer cannot render another persona's workspace by client-side navigation", async ({ page }) => {
  await signIn(page, "customer@example.test");
  for (const r of ["/app/ops", "/app/finance", "/app/fleet", "/app/courier", "/app/crm", "/app/simulator", "/app/audit"]) {
    await page.goto("/app/customer");
    await page.waitForLoadState("networkidle");
    await page.evaluate((h) => (window as unknown as NextWindow).next.router.push(h), r);
    await page.waitForURL((u) => u.pathname === r);
    await expect(page.getByRole("heading", { level: 1 }), r).toHaveText("This workspace is not available to you");
  }
});

test("B48: skip link, current-page marker and focus on form outcomes", async ({ page }) => {
  await signIn(page, "customer@example.test");
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Skip to content" });
  await expect(skip).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("main#main")).toBeFocused();

  const nav = page.getByRole("navigation", { name: "Workspaces" });
  await expect(nav.getByRole("link", { name: "My deliveries" })).toHaveAttribute("aria-current", "page");
  const own = page.locator("aside details", { has: page.getByText("My account") });
  await own.locator("summary").click(); await own.getByRole("link", { name: "Privacy & data" }).click();
  await expect(page.getByRole("heading", { name: "Privacy & your data" })).toBeVisible();
  await expect(own.locator("summary + div")).toBeHidden(); await own.locator("summary").click();                                 // a chosen page closes the menu
  await expect(own.getByRole("link", { name: "Privacy & data" })).toHaveAttribute("aria-current", "page");     // updated on soft navigation
  await expect(nav.getByRole("link", { name: "My deliveries" })).not.toHaveAttribute("aria-current", "page");

  // a refused form posts back an error; focus lands on it so keyboard and screen-reader users hear the outcome
  await page.getByRole("button", { name: "Request erasure" }).click();
  await expect(page.locator("[data-flash=error]")).toBeFocused();
});

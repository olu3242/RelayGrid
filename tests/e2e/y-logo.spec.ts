import { test, expect } from "@playwright/test";

/** The logo leads to the landing page from everywhere, and someone who is signed in finds the way back from there. */
test("the logo opens the landing page from every kind of page", async ({ page }) => {
  const click = async () => {
    await page.getByRole("link", { name: "Ziplogistics home" }).first().click();
    await expect(page).toHaveURL(/:\d+\/$/);
    await expect(page.getByRole("heading", { level: 1, name: /Local delivery/ })).toBeVisible();
  };
  for (const from of ["/signin", "/auth/recover", `/track/${"0".repeat(48)}`, "/apply", "/"]) { await page.goto(from); await click(); }
  const header = page.locator(".znav .zacts");
  await expect(header.getByRole("link", { name: "Sign in" }).first()).toBeVisible();

  await page.goto("/signin");
  await page.getByLabel("Email").fill("ops@relaygrid.test");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\/[a-z]/);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/app/ops");
    await click();
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await header.getByRole("link", { name: "Open app" }).first().click();
  await page.waitForURL(/\/app\/ops/);
});

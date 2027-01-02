import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

// B35 / G50 through the running app: readiness register R01–R50 and gates. A GO without evidence is refused with the
// exact missing items; a PASS without provenance is refused; a NO-GO is recorded.
async function signIn(page: import("@playwright/test").Page, email: string) {
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  // The sign-in action redirects to /app, which redirects again to the persona's workspace. Wait for that final page so a
  // following page.goto is not interrupted by the in-flight client navigation (seen in Firefox and WebKit).
  await page.waitForURL(/\/app\/[a-z]/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.waitForLoadState("networkidle");
}

test("G50: pilot launch stays NO-GO without mandatory evidence; PASS needs provenance", async ({ page }) => {
  await signIn(page, "hq@relaygrid.test");
  await page.goto("/app/readiness");
  await expect(page.getByRole("heading", { level: 1, name: "Pilot readiness" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "R50", exact: true })).toBeVisible();
  await expect(page.getByText("Controlled San Antonio pilot")).toBeVisible();

  const pilot = page.locator("form", { has: page.getByLabel("Decision for Controlled San Antonio pilot") });
  await pilot.getByLabel("Decision for Controlled San Antonio pilot").selectOption("GO");
  await pilot.getByLabel("Rationale for Controlled San Antonio pilot").fill("launch the pilot next Monday please");
  await pilot.getByLabel("Commit for Controlled San Antonio pilot").fill("abcdef1");
  await pilot.getByRole("button", { name: "Record" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "prerequisite gate uat has no GO decision" })).toBeVisible();

  const r31 = page.locator("form", { has: page.getByLabel("Status for R31") });
  await r31.getByLabel("Status for R31").selectOption("PASS");
  await r31.getByLabel("Evidence for R31").fill("routing adapter contract tests pass locally");
  await r31.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "PASS needs the environment and the commit SHA" })).toBeVisible();

  const r46 = page.locator("form", { has: page.getByLabel("Status for R46") });
  await r46.getByLabel("Status for R46").selectOption("BLOCKED");
  await r46.getByLabel("Evidence for R46").fill("no screening provider contracted (NO-GO paid commitments)");
  await r46.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("R46 set to BLOCKED (audited).")).toBeVisible();

  await pilot.getByLabel("Decision for Controlled San Antonio pilot").selectOption("NO_GO");
  await pilot.getByLabel("Rationale for Controlled San Antonio pilot").fill("mandatory pilot evidence is missing (R50 not tested)");
  await pilot.getByRole("button", { name: "Record" }).click();
  await expect(page.getByText("controlled_pilot: NO_GO recorded (audited).")).toBeVisible();

  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
});

test("B21: finance exports a balanced journal; a merchant owner downloads a statement; a dispatcher cannot", async ({ page }) => {
  await signIn(page, "finance@relaygrid.test");
  const j = await page.request.get("/app/finance/export");
  expect(j.status()).toBe(200);
  const jt = await j.text();
  const m = /debits (\d+) = credits (\d+)/.exec(jt);
  expect(m && m[1] === m[2]).toBe(true);
  expect(jt).toContain("entry_date,entry_id,entry_kind,account_code");

  await page.context().clearCookies({ name: /^rg_(?!view$)/ });
  await signIn(page, "owner@alamo-florist.test");
  await page.goto("/app/merchant");
  const href = await page.getByRole("link", { name: "Download this month's statement" }).getAttribute("href");
  const s = await page.request.get(href!);
  expect(s.status()).toBe(200);
  expect(await s.text()).toMatch(/^# Statement .* opening -?\d+ cents; closing -?\d+ cents/);

  await page.context().clearCookies({ name: /^rg_(?!view$)/ });
  await signIn(page, "dispatch@alamo-florist.test");
  await expect(page.getByRole("link", { name: "Download this month's statement" })).toHaveCount(0);
  const d = await page.request.get(href!);
  expect(d.status()).toBe(403);
});

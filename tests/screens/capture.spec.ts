import { test, type Page } from "@playwright/test";

// Runs after tests/e2e/pilot.spec.ts on the same seeded database (synthetic data only).
test.describe.configure({ mode: "serial" });
const OUT = "docs/screenshots";

async function signIn(page: Page, email: string) {
  await page.context().clearCookies({ name: /^rg_(?!view$)/ });
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\/[a-z]/);
  await page.waitForLoadState("networkidle");
}
const shot = (page: Page, name: string) => page.screenshot({ path: `${OUT}/${name}.jpg`, fullPage: true, type: "jpeg", quality: 82 });

test("capture workspaces", async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto("/"); await shot(page, "01-landing");
  await signIn(page, "hq@relaygrid.test");
  for (const [p, n] of [["/app/hq", "02-hq-command-center"], ["/app/simulator", "03-simulator"], ["/app/agents", "04-agents"], ["/app/crm", "05-crm"],
    ["/app/network", "06-network"], ["/app/readiness", "07-readiness"]] as const) { await page.goto(p); await shot(page, n); }
  await signIn(page, "ops@relaygrid.test"); await page.goto("/app/ops"); await shot(page, "08-ops");
  await signIn(page, "dispatch@alamo-florist.test"); await page.goto("/app/merchant"); await shot(page, "09-merchant");
  await signIn(page, "eve@couriers.test"); await page.goto("/app/courier"); await shot(page, "10-courier");
  await signIn(page, "finance@relaygrid.test"); await page.goto("/app/finance"); await shot(page, "11-finance");
  await signIn(page, "customer@example.test"); await page.goto("/app/customer"); await shot(page, "12-customer");
  await signIn(page, "owner@mission-fleet.test"); await page.goto("/app/fleet"); await shot(page, "13-fleet");
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "eve@couriers.test"); await page.goto("/app/courier"); await shot(page, "14-courier-mobile");
  // B21–B35 screens
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, "hq@relaygrid.test");
  for (const [p, n] of [["/app/economics", "15-founder-economics"], ["/app/health", "16-system-health"], ["/app/readiness", "17-readiness-gates"]] as const) { await page.goto(p); await shot(page, n); }
  await signIn(page, "operator@territory-partner.test"); await page.goto("/app"); await shot(page, "18-disabled-workspace");
  await signIn(page, "dispatch@alamo-florist.test"); await page.goto("/app/finance"); await shot(page, "19-route-guard-refusal");
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, "ezra@couriers.test"); await page.goto("/app/courier"); await shot(page, "20-courier-offline-sync-360");
  await signIn(page, "owner@alamo-florist.test"); await page.goto("/app/merchant"); await shot(page, "21-merchant-statement-360");
});

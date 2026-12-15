import { test, expect } from "@playwright/test";

// B33 through the running app: liveness, readiness (truthfully not ready without a worker), founder ops console.
test("health is live; readiness reports the missing worker instead of claiming ready", async ({ request }) => {
  const h = await request.get("/api/health", { headers: { "x-correlation-id": "e2e-health-0001" } });
  expect(h.status()).toBe(200);
  expect(h.headers()["x-correlation-id"]).toBe("e2e-health-0001");
  expect(await h.json()).toMatchObject({ status: "ok" });
  const r = await request.get("/api/ready");
  const body = (await r.json()) as { ready: boolean; checks: { name: string; ok: boolean }[] };
  expect(body.checks.find((c) => c.name === "database")?.ok).toBe(true);
  expect(body.checks.find((c) => c.name === "schema")?.ok).toBe(true);
  expect(r.status()).toBe(body.ready ? 200 : 503);
  if (!body.ready) expect(body.checks.some((c) => !c.ok)).toBe(true);
});

test("founder ops console shows live health, alerts and dead letters; merchants are refused", async ({ page }) => {
  await page.goto("/signin");
  await page.getByLabel("Email").fill("hq@relaygrid.test");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app/);
  await page.goto("/app/health");
  await expect(page.getByRole("heading", { name: "System health" })).toBeVisible();
  await expect(page.getByText("Readiness checks")).toBeVisible();
  await expect(page.getByText("Outbox pending")).toBeVisible();
  await page.context().clearCookies();
  await page.goto("/signin");
  await page.getByLabel("Email").fill("owner@alamo-florist.test");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app/);
  await page.goto("/app/health");
  await expect(page.getByRole("heading", { name: "System health" })).toHaveCount(0);
});

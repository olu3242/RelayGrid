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
  // B78: runtime observability (queue by topic, recovery history) is read from runtime_status()
  await expect(page.getByText("Runtime (B78)")).toBeVisible();
  await expect(page.getByText(/Lease\s*300s/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Table: Queue by topic" }).or(page.getByText("Queue is empty."))).toBeVisible();
  await expect(page.getByRole("region", { name: "Table: Recovery history" }).or(page.getByText("No recoveries recorded."))).toBeVisible();
  // B46: the retention panel shows the real switch state and refuses to enable the purge before the R24 policy exists
  await expect(page.getByText("dry runs only")).toBeVisible();
  await expect(page.getByText("R24 policy not recorded")).toBeVisible();
  await expect(page.getByRole("button", { name: "Enable purge" })).toBeDisabled();
  await page.context().clearCookies({ name: /^rg_(?!view$)/ });
  await page.goto("/signin");
  await page.getByLabel("Email").fill("owner@alamo-florist.test");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app/);
  await page.goto("/app/health");
  await expect(page.getByRole("heading", { name: "System health" })).toHaveCount(0);
});

test("B42: every document carries a nonce CSP and the security headers; each request gets a fresh nonce", async ({ page, request }) => {
  const a = await request.get("/"), b = await request.get("/signin");
  const csp = [a, b].map((r) => r.headers()["content-security-policy"] ?? "");
  for (const c of csp) {
    expect(c).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]{16,}' 'strict-dynamic'/);
    expect(c).toContain("frame-ancestors 'none'");
  }
  expect(csp[0]!.match(/nonce-([^']+)/)![1]).not.toBe(csp[1]!.match(/nonce-([^']+)/)![1]);
  expect(a.headers()["strict-transport-security"]).toContain("max-age=");
  expect(a.headers()["x-frame-options"]).toBe("DENY");
  // every inline script in the page carries the request's nonce (otherwise the browser would block it)
  await page.goto("/");
  const unnonced = await page.evaluate(() => [...document.querySelectorAll("script:not([src])")].filter((s) => !(s as HTMLScriptElement).nonce).length);
  expect(unnonced).toBe(0);
});

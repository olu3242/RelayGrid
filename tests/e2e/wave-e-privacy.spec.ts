import { test, expect, type Page } from "@playwright/test";

async function signIn(page: Page, email: string) {
  await page.context().clearCookies({ name: /^rg_(?!view$)/ });
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\/[a-z]/);
}

// B45: a customer downloads their own data and asks for erasure; HQ sees the request with its live blockers and refuses it.
test("B45: customer exports own data and requests erasure; HQ reviews it with live blockers and refuses with a note", async ({ page }) => {
  await signIn(page, "customer@example.test");
  await page.getByText("My account").click(); await page.getByRole("link", { name: "Privacy & data" }).click();
  await expect(page.getByRole("heading", { name: "Privacy & your data" })).toBeVisible();

  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download my data (JSON)" }).click()]);
  expect(dl.suggestedFilename()).toMatch(/^relaygrid-my-data-\d{4}-\d{2}-\d{2}\.json$/);
  const data = JSON.parse(await (await import("node:fs/promises")).readFile((await dl.path())!, "utf8")) as Record<string, unknown>;
  expect((data.account as { email: string }).email).toBe("customer@example.test");
  expect(Array.isArray(data.orders_as_customer)).toBe(true);

  await page.reload();
  await expect(page.getByRole("cell", { name: "export", exact: true })).toBeVisible();          // the download is on record
  await page.getByRole("button", { name: "Request erasure" }).click();
  await expect(page.locator("[data-flash=error]")).toContainText("Tick the box");            // confirmation is required
  await page.getByLabel("I understand my account will be closed permanently").check();
  await page.getByLabel("Reason (optional)").fill("e2e: no longer using the service");
  await page.getByRole("button", { name: "Request erasure" }).click();
  await expect(page.locator("[data-flash=ok]")).toContainText("Erasure request received");
  await expect(page.getByText("Your erasure request is being reviewed.")).toBeVisible();

  // export of someone else's data is impossible: the route only ever reads the caller
  await page.context().clearCookies({ name: /^rg_(?!view$)/ });
  const anon = await page.request.get("/app/privacy/export", { maxRedirects: 0 });
  expect(anon.status()).not.toBe(200);
  expect(anon.headers()["content-disposition"] ?? "").not.toContain("attachment");

  await signIn(page, "hq@relaygrid.test");
  await page.goto("/app/privacy");
  const row = page.getByRole("row").filter({ hasText: "customer@example.test" }).filter({ hasText: "erasure" });
  // blockers are computed live (open orders, routes, payouts, disputes, legal hold, sole ownership); the seed customer has none
  await expect(row.getByRole("cell", { name: "none", exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: "Erase" })).toBeEnabled();
  await row.getByLabel("Decision note").fill("e2e: refused, the requester withdrew by phone");
  await row.getByRole("button", { name: "Refuse" }).click();
  await expect(page.locator("[data-flash=ok]")).toContainText("Request refused");
  // B81: only an approval plans erasure tasks (identity provider, evidence files); a refusal plans none
  await expect(page.getByRole("heading", { name: "Erasure tasks (owner/admin)" })).toBeVisible();
  await expect(page.getByText("No erasure tasks.")).toBeVisible();

  // B47: the refusal is in the audit trail with the request's correlation id, and that id finds it again
  await page.getByRole("link", { name: "Audit trail" }).click();
  await page.getByLabel("Action starts with").fill("privacy.erasure_refused");
  await page.getByRole("button", { name: "Search" }).click();
  const audit = page.getByRole("row").filter({ hasText: "privacy.erasure_refused" }).first();
  await expect(audit).toBeVisible();
  const corr = audit.getByRole("link");
  const id = (await corr.textContent())!.trim();
  expect(id).toMatch(/^[A-Za-z0-9._-]{8,80}$/);
  await corr.click();
  await expect(page.getByLabel("Correlation id")).toHaveValue(id);
  await expect(page.getByRole("row").filter({ hasText: "privacy.erasure_refused" })).toHaveCount(1);
  await page.goto("/app/audit?correlation=bad%20id%3B");
  await expect(page.getByText("A correlation id is 8–80")).toBeVisible();
  await expect(page.getByText("No audit events match.")).toBeVisible();

  await signIn(page, "customer@example.test");
  await page.goto("/app/privacy");
  await expect(page.getByRole("cell", { name: "e2e: refused, the requester withdrew by phone" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Request erasure" })).toBeVisible();   // a new request is possible again

  await signIn(page, "dispatch@alamo-florist.test");
  await page.goto("/app/privacy");
  await expect(page.getByText("Privacy request queue")).toHaveCount(0);           // merchants never see others' requests
  await expect(page.getByText("Erasure tasks")).toHaveCount(0);
});

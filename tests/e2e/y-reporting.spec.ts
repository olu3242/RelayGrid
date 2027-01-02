import { test, expect } from "@playwright/test";

/** The dashboard and the Power BI connection as the owner uses them: read a chart by keyboard, switch the feed on, make a key, read with it, turn it off. */
test("HQ reads the dashboard, connects an outside tool, and turns it off again", async ({ page, request }) => {
  await page.goto("/signin");
  await page.getByLabel("Email").fill("hq@relaygrid.test");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\//);

  await page.goto("/app/insights");
  await page.getByRole("link", { name: "7 days" }).click();
  await expect(page.getByRole("link", { name: "7 days" })).toHaveAttribute("aria-current", "true");
  const chart = page.getByRole("group", { name: /^Deliveries\./ });
  await chart.focus();
  await expect(async () => { await page.keyboard.press("End"); await expect(chart.locator("[aria-live]")).toContainText(/This period \d+, Period before \d+/, { timeout: 500 }); }).toPass();
  await page.getByText("Show the numbers").first().click();
  await expect(page.getByRole("region", { name: "Numbers: Deliveries" }).getByRole("row")).toHaveCount(8);

  const ok = page.locator('[data-flash="ok"][role="status"]');
  const flip = async (to: "on" | "off") => {
    await page.goto("/app/settings");
    await page.getByLabel("Reason for Reports for Power BI").fill("browser test");
    await page.getByRole("button", { name: `Turn ${to} Reports for Power BI` }).click();
    await expect(ok).toBeVisible();
  };
  await page.getByRole("link", { name: "Power BI" }).click();
  await expect(page.getByText("This is switched off.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Make a key" })).toHaveCount(0);
  await flip("on");
  await page.goto("/app/insights/power-bi");
  await page.getByLabel("What is it for").fill("Browser test");
  await page.getByRole("button", { name: "Make a key" }).click();
  const key = (await page.getByTestId("secret").textContent())!;
  expect(key).toMatch(/^rgr_[0-9a-f]{48}$/);
  const read = () => request.get("/api/reports/merchants", { headers: { authorization: `Basic ${Buffer.from(`report:${key}`).toString("base64")}` } });
  const r = await read();
  expect(r.status()).toBe(200);
  expect(((await r.json()) as { rows: { merchant: string }[] }).rows.map((x) => x.merchant)).toContain("Alamo Florist");
  await page.getByText("Query: deliveries").click();
  await expect(page.getByLabel("Query: deliveries")).toContainText("api/reports/deliveries");
  await page.getByRole("button", { name: "Turn off Browser test" }).click();
  await expect(ok).toContainText("Key turned off");
  expect((await read()).status()).toBe(401);
  await flip("off");
});

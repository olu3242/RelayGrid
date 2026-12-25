import { test, expect } from "@playwright/test";
import pg from "pg";

/** HQ keeps rendering when an optional section's query fails, and says which one failed. Functions are restored afterwards. */
const BROKEN = ["continuity_status", "courier_onboarding_queue"];
let db: pg.Client;
test.beforeAll(async () => { db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect(); });
test.afterAll(async () => { await db.end(); });

test("HQ renders with failed optional sections named, not shown as empty", async ({ page }) => {
  await page.goto("/signin");
  await page.getByLabel("Email").fill("hq@relaygrid.test");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\//);
  const notice = page.getByText(/^Could not be loaded:/);
  await page.goto("/app/hq");
  await expect(page.getByRole("heading", { level: 1, name: "Good morning." })).toBeVisible();
  await expect(notice).toHaveCount(0);

  for (const f of BROKEN) await db.query(`alter function public.${f}() rename to ${f}_e2e_off`);
  try {
    await page.goto("/app/hq");
    await expect(page.getByRole("heading", { level: 1, name: "Good morning." })).toBeVisible();
    await expect(notice).toContainText("business continuity, courier onboarding queue.");
    await expect(page.getByText("The courier onboarding queue could not be loaded.")).toBeVisible();
    await expect(page.getByText("No couriers awaiting review.")).toHaveCount(0);
  } finally {
    for (const f of BROKEN) await db.query(`alter function public.${f}_e2e_off() rename to ${f}`);
  }
});

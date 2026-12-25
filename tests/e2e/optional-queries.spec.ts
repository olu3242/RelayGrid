import { test, expect, type Page } from "@playwright/test";
import pg from "pg";

/** HQ and Operations keep rendering when an optional query fails, and say what is unknown. Database changes are undone afterwards. */
const BROKEN = ["continuity_status", "courier_onboarding_queue"];
let db: pg.Client;
test.beforeAll(async () => { db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect(); });
test.afterAll(async () => { await db.end(); });

async function signIn(page: Page, email: string) {
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\//);
}

test("HQ renders with failed optional sections named, not shown as empty", async ({ page }) => {
  await signIn(page, "hq@relaygrid.test");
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

test("Operations shows intake as unknown, and offers only Pause, when its status cannot be loaded", async ({ page }) => {
  const OPS = "00000000-0000-0000-0000-0000000000f2", HQ = "00000000-0000-0000-0000-0000000000f1";
  const { rows } = await db.query<{ id: string }>(
    `insert into public.continuity_handovers (backup_user_id, declared_by, reason, unavailable_until, status, ack_due_at)
     values ($1, $2, 'e2e intake fallback', now() + interval '1 hour', 'active', now()) returning id`, [OPS, HQ]);
  const id = rows[0]!.id;
  const setting = (await db.query<{ v: unknown }>("select app_private.setting('intake_restriction') v")).rows[0]!.v;
  const unknown = page.getByText(/^Intake status unknown/);
  const pause = page.getByRole("button", { name: "Pause new intake" }), reopen = page.getByRole("button", { name: "Reopen intake" });
  let off = false;
  try {
    await db.query("insert into public.continuity_delegations (handover_id, user_id, responsibility, expires_at) values ($1, $2, 'intake_control', now() + interval '1 hour')", [id, OPS]);
    await signIn(page, "ops@relaygrid.test");
    await page.goto("/app/ops");
    await expect(pause).toBeVisible();
    await expect(unknown).toHaveCount(0);

    // really paused, then the status becomes unreadable: the page must not claim either state or offer to reopen
    await page.getByLabel("Intake reason").fill("e2e pause check");
    await pause.click();
    await expect(reopen).toBeVisible();
    await db.query("alter function public.continuity_status() rename to continuity_status_e2e_off"); off = true;
    await page.goto("/app/ops");
    await expect(page.getByRole("heading", { level: 1, name: "Operations" })).toBeVisible();
    await expect(unknown).toBeVisible();
    await expect(reopen).toHaveCount(0);
    await expect(pause).toBeVisible();
    await db.query("alter function public.continuity_status_e2e_off() rename to continuity_status"); off = false;

    await page.goto("/app/ops");
    await page.getByLabel("Intake reason").fill("e2e reopen check");
    await reopen.click();
    await expect(pause).toBeVisible();
  } finally {
    if (off) await db.query("alter function public.continuity_status_e2e_off() rename to continuity_status");
    await db.query("delete from public.continuity_delegations where handover_id = $1", [id]);
    await db.query("delete from public.continuity_handovers where id = $1", [id]);
    await db.query("update app_private.settings set value = $1 where key = 'intake_restriction'", [JSON.stringify(setting)]);
  }
});

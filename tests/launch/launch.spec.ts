import { execFile } from "node:child_process";
import { promisify } from "node:util";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Browser, type Page } from "@playwright/test";

/**
 * Zero to a settled delivery on a migrated, EMPTY database with hosted sign-in and MFA enforced. Every step is a screen, except
 * the one-time bootstrap command. Nothing here may insert or fix data: if a step has no screen, this test must fail.
 */
const PW = "correct horse battery";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const flash = (p: Page) => p.locator('[data-flash="ok"][role="status"]');
const problem = (p: Page) => p.locator('[data-flash="error"][role="alert"]');
const section = (p: Page, name: string) => p.locator("section", { has: p.getByRole("heading", { name, exact: true }) });

/** The two screens every newcomer sees, at phone width. */
async function usable(page: Page, shot: string) {
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  const bad = (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.filter((v) => ["serious", "critical"].includes(v.impact ?? ""));
  expect(bad.map((v) => v.id)).toEqual([]);
  if (process.env.LAUNCH_SHOTS) await page.screenshot({ path: `${process.env.LAUNCH_SHOTS}/${shot}.png` });
  await page.setViewportSize({ width: 1280, height: 720 });
}

async function person(browser: Browser, email: string, invite?: string) {
  const page = await (await browser.newContext()).newPage();
  if (invite) { await page.goto(invite); await expect(page.getByText("You have an invitation")).toBeVisible(); }
  else { await page.goto("/signin"); await page.getByRole("link", { name: "Create an account" }).click(); }
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password (12 characters or more)").fill(PW);
  await page.getByLabel("Confirm password").fill(PW);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(flash(page)).toContainText("Check your email");
  const mail = (await (await page.request.get(`${process.env.LAUNCH_FAKE_URL}/outbox`)).json()) as { to: string; link: string }[];
  await page.goto(mail.find((m) => m.to === email)!.link);
  await page.waitForURL(/\/app\/[a-z]/);
  return page;
}
const join = async (page: Page) => { await expect(page).toHaveURL(/\/app\/join/); await page.getByRole("button", { name: "Join organization" }).click(); await page.waitForURL((u) => !u.pathname.endsWith("/join")); };
const linkIn = async (page: Page) => /http\S+\/join\/[0-9a-f]{64}/.exec((await flash(page).textContent()) ?? "")![0];
const localTime = (h: number) => new Date(Date.now() + h * 3600e3).toLocaleString("sv-SE", { timeZone: "America/Chicago" }).slice(0, 16).replace(" ", "T");

test("an empty database becomes a working delivery business: HQ, merchant and courier onboard, deliver and get settled", async ({ browser }) => {
  // founder signs up; the one-time command makes them HQ
  const hq = await person(browser, "founder@example.test");
  await promisify(execFile)("npx", ["tsx", "scripts/hosted/bootstrap-platform.ts", "--email", "founder@example.test", "--zips", "78205,78209,78210", "--reason", "launch rehearsal", "--apply"],
    { env: { ...process.env, BOOTSTRAP_DATABASE_URL: process.env.DATABASE_URL } });
  await hq.goto("/app/hq");
  await hq.getByRole("link", { name: "Verify now" }).click();
  await hq.getByRole("button", { name: "Set up an authenticator app" }).click();
  await hq.getByLabel("6-digit code").fill("246810");
  await hq.getByRole("button", { name: "Verify", exact: true }).click();
  await hq.waitForURL(/\/app\/hq/);
  await expect(hq.getByRole("link", { name: "Verify now" })).toHaveCount(0);
  // a later sign-in asks for the code instead of enrolling again
  await hq.getByRole("button", { name: "Sign out" }).click();
  await hq.waitForURL((u) => u.pathname === "/");
  await hq.goto("/signin");
  await hq.getByLabel("Email").fill("founder@example.test"); await hq.getByLabel("Password").fill(PW);
  await hq.getByRole("button", { name: "Sign in" }).click();
  await hq.waitForURL(/\/app\/hq/);
  await hq.getByRole("link", { name: "Verify now" }).click();
  await expect(hq.getByRole("button", { name: "Set up an authenticator app" })).toHaveCount(0);
  await hq.getByLabel("6-digit code").fill("246810");
  await hq.getByRole("button", { name: "Verify", exact: true }).click();
  await hq.waitForURL(/\/app\/hq/);

  // merchant: created by HQ, joins through the link, verified by HQ
  await hq.getByText("Create partner organization").click();
  await hq.getByLabel("Organization name").fill("Southtown Books");
  await hq.getByLabel("Owner email").fill("owner@southtown.test");
  await hq.getByRole("button", { name: "Create organization" }).click();
  await expect(flash(hq)).toContainText("Organization created");
  const merchantLink = await linkIn(hq);
  const merchant = await person(browser, "owner@southtown.test", merchantLink);
  await usable(merchant, "join");
  await join(merchant);
  await expect(merchant.getByRole("heading", { level: 1 })).toHaveText("Southtown Books");
  await hq.goto("/app/hq");
  const org = section(hq, "Verification queue").locator("tr", { hasText: "Southtown Books" });
  await org.getByLabel("Verification note for Southtown Books").fill("registration checked");
  await org.getByRole("button", { name: "Record" }).click();
  await expect(flash(hq)).toContainText("Organization verified");

  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto("/auth/signup"); await usable(visitor, "signup"); await visitor.context().close();

  // the link is not transferable
  const stranger = await person(browser, "stranger@example.test", merchantLink);
  await stranger.getByRole("button", { name: "Join organization" }).click();
  await expect(problem(stranger)).toBeVisible();

  // courier: invited by HQ, saves a profile from a street address, is reviewed and activated, sets hours
  if (process.env.LAUNCH_SHOTS) await section(hq, "Invite couriers & staff").screenshot({ path: `${process.env.LAUNCH_SHOTS}/invite.png` });
  const team = section(hq, "Invite couriers & staff");
  await team.getByLabel("Invitee email").fill("cora@couriers.test");
  await team.getByRole("button", { name: "Create invitation" }).click();
  await expect(flash(hq)).toContainText("Invitation created");
  const courier = await person(browser, "cora@couriers.test", await linkIn(hq));
  await join(courier);
  await expect(courier).toHaveURL(/\/app\/courier/);
  await courier.getByLabel(/^Start address/).fill("300 Alamo Plaza");
  await courier.getByLabel("Start ZIP").fill("78205");
  await courier.getByRole("button", { name: "Save", exact: true }).click();
  await expect(flash(courier)).toContainText("Profile saved");
  await expect(courier.getByLabel("Home lat")).toHaveValue(/^29\.4252/);
  await courier.getByLabel("Start", { exact: true }).fill(localTime(-1));
  await courier.getByLabel("End", { exact: true }).fill(localTime(9));
  await courier.getByRole("button", { name: "Add window" }).click();
  await expect(flash(courier)).toContainText("Availability added");
  await hq.goto("/app/hq");
  const cq = () => section(hq, "Verification queue").locator("tr", { has: hq.getByRole("button", { name: "Record review" }) });
  await cq().getByLabel(/^Verification expires/).fill(new Date(Date.now() + 200 * 86400e3).toISOString().slice(0, 10));
  await cq().getByRole("button", { name: "Record review" }).click();
  await expect(flash(hq)).toContainText("Verification recorded");
  await cq().getByLabel(/^Status reason/).fill("reviewed for launch");
  await cq().getByRole("button", { name: "Set", exact: true }).click();
  await expect(flash(hq)).toContainText("Courier activated");
  await courier.reload();
  await expect(courier.getByText("eligible for offers")).toBeVisible();

  // an hour later the session has lapsed: it is renewed without signing in again
  await courier.context().clearCookies({ name: /^rg_(session|sb_at)$/ });
  await courier.goto("/app/courier");
  await expect(courier.getByText("eligible for offers")).toBeVisible();

  // merchant books with addresses only
  const book = async (ref: string, drop: string) => {
    const f = merchant.locator("form", { has: merchant.getByRole("button", { name: "Create & quote" }) });
    await f.getByLabel("Reference").fill(ref);
    await f.getByLabel("Pickup address").fill("1100 S Alamo St"); await f.getByLabel("Pickup ZIP").fill("78210");
    await f.getByLabel("Drop-off address").fill(drop); await f.getByLabel("Drop-off ZIP").fill("78209");
    await f.getByLabel("Recipient", { exact: true }).fill("Rosa M"); await f.getByLabel("Recipient phone").fill("+1 210 555 0142");
    await f.getByRole("button", { name: "Create & quote" }).click();
  };
  await merchant.goto("/app/merchant");
  await book("BAD-1", "1 Nowhere Rd");
  await expect(flash(merchant)).toContainText("drop-off address could not be found");
  await book("L-001", "6000 Broadway");
  await expect(flash(merchant)).toContainText(/quoted at \$\d+\.\d\d/);
  const order = () => merchant.locator("tr", { hasText: "L-001" });
  await order().getByRole("button", { name: "Confirm" }).click(); await expect(flash(merchant)).toContainText("confirmed");
  await order().getByRole("button", { name: "Mark ready" }).click(); await expect(flash(merchant)).toContainText("ready for pickup");

  // the founder runs operations alone
  await hq.getByRole("link", { name: "Operations", exact: true }).click();
  await hq.getByRole("button", { name: "Plan routes" }).click();
  await expect(flash(hq)).toContainText("Planned 1 route(s) covering 1 order(s)");
  await hq.getByRole("button", { name: /^Offer$/ }).click();
  await expect(flash(hq)).toContainText("Offered to 1 courier(s)");

  await courier.reload();
  await courier.getByRole("button", { name: "Accept" }).click();
  await expect(flash(courier)).toContainText("Route accepted");
  const step = async (name: string) => { await courier.getByRole("button", { name, exact: true }).click(); await expect(flash(courier)).toContainText("Marked"); };
  await step("arrived pickup");
  await courier.getByPlaceholder("scan / reference").fill("L-001");
  await courier.getByRole("button", { name: "Scan" }).click(); await expect(flash(courier)).toContainText("pickup scan recorded");
  await step("picked up"); await step("in transit"); await step("arrived dropoff");
  const photo = courier.locator("form", { has: courier.getByRole("button", { name: "Photo", exact: true }) });
  await photo.locator('input[type="file"]').setInputFiles({ name: "door.png", mimeType: "image/png", buffer: PNG });
  await photo.getByRole("button", { name: "Photo", exact: true }).click(); await expect(flash(courier)).toContainText("delivery photo recorded");
  await step("delivered");

  await merchant.reload();
  await expect(order()).toContainText("delivered");
  await hq.getByRole("link", { name: "Finance", exact: true }).click();
  await hq.locator("tr", { hasText: "L-001" }).getByRole("button", { name: "Settle" }).click();
  await expect(flash(hq)).toContainText("settled");
  await expect(hq.getByText("balanced", { exact: true })).toBeVisible();
  await courier.reload();
  await expect(courier.getByText("Pay accrued (unpaid)").locator("..")).toContainText(/\$[1-9]/);
});

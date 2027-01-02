import pg from "pg";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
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
const section = (p: Page, name: string | RegExp) => p.locator("section", { has: p.getByRole("heading", { name, exact: true }) });

/** The screen fits a phone and has no serious accessibility problem. */
async function usable(page: Page, shot: string) {
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)));   // cards fade in; contrast is judged once they have
  await expect(page).toHaveTitle(/./);                                                                    // a page that swaps in place has no title for an instant; one that never gets it fails here
  const bad = (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.filter((v) => ["serious", "critical"].includes(v.impact ?? ""));
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 160)).join(" | ")}`)).toEqual([]);
  if (process.env.LAUNCH_SHOTS) await page.screenshot({ path: `${process.env.LAUNCH_SHOTS}/${shot}.png` });
  await page.setViewportSize({ width: 1280, height: 720 });
}

/** Opens the newest emailed link, after a mail scanner has opened it twice: that must not use it up. */
async function openMail(page: Page, email: string, type: "signup" | "recovery") {
  const mail = (await (await page.request.get(`${process.env.LAUNCH_FAKE_URL}/outbox`)).json()) as { to: string; link: string }[];
  const link = mail.filter((m) => m.to === email && m.link.endsWith(`type=${type}`)).at(-1)!.link;
  for (let i = 0; i < 2; i++) expect((await page.request.get(link)).status()).toBe(200);
  await page.goto(link); return link;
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
  await openMail(page, email, "signup"); await page.getByRole("button", { name: "Confirm my email" }).click();
  await page.waitForURL(/\/app\/[a-z]/);
  return page;
}
const join = async (page: Page) => { await expect(page).toHaveURL(/\/app\/join/); await page.getByRole("button", { name: "Join organization" }).click(); await page.waitForURL((u) => !u.pathname.endsWith("/join")); };
const linkIn = async (page: Page) => /http\S+\/join\/[0-9a-f]{64}/.exec((await flash(page).textContent()) ?? "")![0];
const localTime = (h: number) => new Date(Date.now() + h * 3600e3).toLocaleString("sv-SE", { timeZone: "America/Chicago" }).slice(0, 16).replace(" ", "T");

test.describe.configure({ mode: "serial" });
let hq: Page, merchant: Page, courier: Page, stranger: Page, worker: ChildProcess | undefined;
const entry = (name: string) => section(hq, /^In progress/).getByRole("listitem").filter({ has: hq.getByRole("list", { name: `Progress of ${name}` }) });
const crew: Page[] = [];                                                                                // couriers who stay signed in for the later days
test.afterAll(() => { worker?.kill("SIGTERM"); });

/** Invited by HQ, saves a profile from a street address, sets hours, is reviewed and activated: every step on a screen. */
async function onboardCourier(browser: Browser, email: string, name: string) {
  await hq.goto("/app/hq");
  await section(hq, "Onboarding").getByRole("link", { name: "Add courier" }).click();
  await hq.getByLabel("Their email").fill(email);
  await hq.getByRole("button", { name: "Create link" }).click();
  await expect(flash(hq)).toContainText("Invitation created");
  const courier = await person(browser, email, await linkIn(hq));
  await join(courier);
  await expect(courier).toHaveURL(/\/app\/courier/);
  await courier.getByText("My account").click(); await courier.getByRole("link", { name: "Account", exact: true }).click();                                          // so HQ sees who they are
  await courier.getByLabel("Name").fill(name); await courier.getByLabel("Phone").fill("+1 210 555 0160"); await courier.getByRole("button", { name: "Save profile" }).click(); await expect(flash(courier)).toContainText("Profile saved");
  await courier.goto("/app/courier");
  await courier.getByLabel(/^Start address/).fill("300 Alamo Plaza");
  await courier.getByLabel("Start ZIP").fill("78205");
  await courier.getByRole("button", { name: "Save", exact: true }).click();
  await expect(flash(courier)).toContainText("Profile saved");
  await expect(courier.getByLabel("Home lat")).toHaveValue(/^29\.4252/);
  await courier.getByLabel("Start", { exact: true }).fill(localTime(-1));
  await courier.getByLabel("End", { exact: true }).fill(localTime(9));
  await courier.getByRole("button", { name: "Add window" }).click();
  await expect(flash(courier)).toContainText("Availability added");
  await hq.goto("/app/onboard");
  const cq = () => entry(name);
  await cq().getByLabel(/^First expiry date/).fill(new Date(Date.now() + 200 * 86400e3).toISOString().slice(0, 10));
  await cq().getByRole("button", { name: "Record review" }).click();
  await expect(flash(hq)).toContainText("Review recorded");
  await cq().getByRole("button", { name: "Activate" }).click();
  await expect(flash(hq)).toContainText("Courier activated");
  await courier.reload();
  await expect(courier.getByText("eligible for offers")).toBeVisible();
  return courier;
}

test("an empty database becomes a working delivery business: HQ, merchant and courier onboard, deliver and get settled", async ({ browser }) => {
  // founder signs up; the one-time command makes them HQ
  hq = await person(browser, "founder@example.test");
  await promisify(execFile)("npx", ["tsx", "scripts/hosted/bootstrap-platform.ts", "--email", "founder@example.test", "--zips", "78205,78209,78210", "--reason", "launch rehearsal", "--apply"],
    { env: { ...process.env, BOOTSTRAP_DATABASE_URL: process.env.DATABASE_URL } });
  await hq.goto("/app/hq");
  await hq.getByRole("link", { name: "Verify now" }).click();
  await hq.getByRole("button", { name: "Set up an authenticator app" }).click();
  await expect(hq.getByRole("img", { name: "QR code for your authenticator app" })).toBeVisible(); await expect(hq.getByText("JBSWY3DPEHPK3PXP")).toBeVisible(); await usable(hq, "two-factor-phone");
  // a mistyped code and a fresh start both keep the page usable
  await hq.getByLabel("6-digit code").fill("000000"); await hq.getByRole("button", { name: "Verify", exact: true }).click(); await expect(problem(hq)).toBeVisible(); await expect(hq.getByRole("img", { name: "QR code for your authenticator app" })).toBeVisible();
  await hq.getByRole("button", { name: "Start again with a new code" }).click(); await expect(problem(hq)).toHaveCount(0); await expect(hq.getByRole("img", { name: "QR code for your authenticator app" })).toBeVisible();
  await hq.getByLabel("6-digit code").fill("246810");
  await hq.getByRole("button", { name: "Verify", exact: true }).click();
  await hq.waitForURL(/\/app\/hq/);
  await expect(hq.getByRole("link", { name: "Verify now" })).toHaveCount(0);
  // a later sign-in asks for the code instead of enrolling again
  await hq.getByText("My account").click(); await hq.getByRole("button", { name: "Sign out" }).click();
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
  await section(hq, "Onboarding").getByRole("link", { name: "Add merchant" }).click();
  await hq.getByLabel("Business name").fill("Southtown Books");
  await hq.getByLabel("Owner's email").fill("owner@southtown.test");
  await hq.getByRole("button", { name: "Create link" }).click();
  await expect(flash(hq)).toContainText("Southtown Books added");
  await usable(hq, "onboard-phone");
  const merchantLink = await linkIn(hq);
  merchant = await person(browser, "owner@southtown.test", merchantLink);
  await usable(merchant, "join");
  await join(merchant);
  await expect(merchant.getByRole("heading", { level: 1 })).toHaveText("Southtown Books");
  await hq.goto("/app/onboard");
  const org = entry("Southtown Books");
  await org.getByLabel("What you checked for Southtown Books").fill("registration checked");
  await org.getByRole("button", { name: "Record check" }).click();
  await expect(flash(hq)).toContainText("Business approved");

  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto("/auth/signup"); await usable(visitor, "signup"); await visitor.context().close();

  // the link is not transferable
  stranger = await person(browser, "stranger@example.test", merchantLink);
  await stranger.getByRole("button", { name: "Join organization" }).click();
  await expect(problem(stranger)).toBeVisible();

  // courier: invited by HQ, saves a profile from a street address, is reviewed and activated, sets hours
  courier = await onboardCourier(browser, "cora@couriers.test", "Cora Diaz");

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
  const step = async (name: string) => { await courier.getByRole("button", { name, exact: true }).click(); await expect(flash(courier)).toContainText(`Marked ${name}.`); };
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

test("day two: a corrected order, a recipient's note, a failed attempt, a redelivery with a PIN, recurring orders and support", async ({ browser }) => {
  test.setTimeout(150_000);
  // the worker runs as its own process with the web app's settings, as it does when hosted
  worker = spawn("npx", ["tsx", "src/server/worker.ts"], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, ...JSON.parse(process.env.LAUNCH_APP_ENV!) as Record<string, string> } });

  // on a phone the courier can sign out
  await courier.setViewportSize({ width: 390, height: 844 });
  const menu = courier.getByRole("button", { name: /^Menu, now on/ });
  await menu.click(); await courier.getByText("My account").click(); await expect(courier.getByRole("button", { name: "Sign out" })).toBeVisible(); await usable(courier, "courier-menu-phone"); await courier.setViewportSize({ width: 390, height: 844 }); await menu.click(); await expect(menu).toHaveAttribute("aria-expanded", "false");
  await usable(courier, "courier-phone");

  // merchant: a mistyped address is corrected instead of cancelled and retyped
  await merchant.goto("/app/merchant");
  const form = merchant.locator("form", { has: merchant.getByRole("button", { name: "Create & quote" }) });
  await form.getByLabel("Reference").fill("L-002");
  await form.getByLabel("Pickup address").fill("1100 S Alamo St"); await form.getByLabel("Pickup ZIP").fill("78210");
  await form.getByLabel("Drop-off address").fill("6000 Brodway"); await form.getByLabel("Drop-off ZIP").fill("78209");
  await form.getByLabel("Recipient", { exact: true }).fill("Rosa M"); await form.getByLabel("Recipient phone").fill("+1 210 555 0142");
  await form.getByLabel("Pickup instructions").fill("Ring at the loading dock");
  await form.getByLabel("Drop-off instructions").fill("Fragile, keep upright");
  await form.getByLabel("Ask for a PIN at the door").check(); await form.getByLabel("Remember pickup").check();
  await form.getByRole("button", { name: "Create & quote" }).click();
  await expect(flash(merchant)).toContainText("drop-off address could not be found");
  const order = (ref = "L-002") => merchant.locator("tr", { hasText: ref });
  await order().getByRole("link", { name: "Correct" }).click();
  const fix = section(merchant, /^Correct order/);
  await expect(fix.getByLabel("Drop-off address")).toHaveValue("6000 Brodway");
  await fix.getByLabel("Drop-off address").fill("6000 Broadway");
  await fix.getByRole("button", { name: "Save correction" }).click();
  await expect(flash(merchant)).toContainText(/corrected and priced again at \$\d+/);
  // the saved pickup fills the next delivery
  await section(merchant, "Address book").getByRole("link", { name: "Pick up here" }).click();
  await expect(form.getByLabel("Pickup address")).toHaveValue("1100 S Alamo St");
  await expect(form.getByLabel("Pickup instructions")).toHaveValue("Ring at the loading dock");
  await order().getByRole("button", { name: "Confirm" }).click(); await expect(flash(merchant)).toContainText("confirmed");
  await order().getByRole("button", { name: "Mark ready" }).click(); await expect(flash(merchant)).toContainText("ready for pickup");
  await order().getByRole("button", { name: "New PIN" }).click();
  await expect(flash(merchant)).toContainText("Delivery PIN for order");
  const pin = /: (\d{4})\./.exec((await flash(merchant).textContent()) ?? "")![1]!;

  // the recipient leaves a note through the link the merchant shares
  await order().getByRole("button", { name: "Tracking link" }).click();
  await expect(merchant.getByRole("button", { name: "Text it" })).toBeVisible(); await expect(flash(merchant)).toContainText("/track/");
  const recipient = await (await browser.newContext()).newPage();
  await recipient.goto(/http\S+\/track\/[0-9a-f]{48}/.exec((await flash(merchant).textContent()) ?? "")![0]);
  await recipient.getByLabel("Note for the courier").fill("Gate code 4411");
  await recipient.getByRole("button", { name: "Send note" }).click();
  await expect(flash(recipient)).toContainText("sent to the courier");
  await usable(recipient, "track");
  await expect(recipient.getByText("4411")).toHaveCount(0);

  const dispatchIt = async () => {
    await hq.goto("/app/ops");
    await hq.getByRole("button", { name: "Plan routes" }).click(); await expect(flash(hq)).toContainText("Planned 1 route(s) covering 1 order(s)");
    await hq.getByRole("button", { name: /^Offer$/ }).click(); await expect(flash(hq)).toContainText("Offered to 1 courier(s)");
    await courier.goto("/app/courier");
    await courier.getByRole("button", { name: "Accept" }).click(); await expect(flash(courier)).toContainText("Route accepted");
  };
  const step = async (name: string) => { await courier.getByRole("button", { name, exact: true }).click(); await expect(flash(courier)).toContainText(`Marked ${name}.`); };
  const toDoor = async () => {
    await step("arrived pickup");
    await courier.getByPlaceholder("scan / reference").fill("L-002"); await courier.getByRole("button", { name: "Scan" }).click(); await expect(flash(courier)).toContainText("pickup scan recorded");
    await step("picked up"); await step("in transit"); await step("arrived dropoff");
  };
  const shoot = async (label: string, said: string) => {
    const f = courier.locator("form", { has: courier.getByRole("button", { name: label, exact: true }) });
    await f.locator('input[type="file"]').setInputFiles({ name: "door.png", mimeType: "image/png", buffer: PNG });
    await f.locator("button").click(); await expect(flash(courier)).toContainText(said);
  };

  // first attempt fails; the courier has everything needed at each stop
  await dispatchIt();
  const route = section(courier, "Active route");
  await expect(route).toContainText("Ring at the loading dock"); await expect(route).toContainText("Fragile, keep upright");
  await expect(route).toContainText("Gate code 4411"); await expect(route.getByRole("link", { name: "+1 210 555 0142" })).toHaveAttribute("href", "tel:+12105550142");
  if (process.env.LAUNCH_SHOTS) await route.screenshot({ path: `${process.env.LAUNCH_SHOTS}/route-phone.png` });
  await toDoor();
  await shoot("Attempt photo", "recorded");
  await courier.getByPlaceholder("what happened").fill("nobody answered the door"); await courier.getByRole("button", { name: "Fail", exact: true }).click();
  await expect(route).toContainText("Operations decides what happens next");
  await courier.getByPlaceholder("merchant hand-off ref").fill("returned to Ana"); await courier.getByRole("button", { name: "Hand off" }).click();
  await expect(flash(courier)).toContainText("recorded");

  // operations sends it out again; the PIN proves who took it
  await hq.goto("/app/ops");
  const failed = hq.locator("tr", { hasText: "L-002" }).first();
  await failed.getByLabel("Recovery action").selectOption("redeliver"); await failed.getByLabel("Reason", { exact: true }).fill("recipient is home tonight");
  await failed.getByRole("button", { name: "Apply" }).click();
  await expect(flash(hq)).toContainText("ready for re-planning");
  await dispatchIt(); await toDoor();
  await shoot("Photo", "delivery photo recorded");
  await courier.getByRole("button", { name: "delivered", exact: true }).click();
  await expect(problem(courier)).toContainText("recipient PIN");
  await courier.getByPlaceholder("recipient PIN").fill(pin); await courier.getByRole("button", { name: "Verify", exact: true }).click(); await expect(flash(courier)).toBeVisible();
  await step("delivered");
  await recipient.reload();
  await recipient.getByRole("button", { name: "Send feedback" }).click(); await expect(flash(recipient)).toContainText("Thank you");

  // a standing order is created and priced by the worker; the merchant only confirms it
  await merchant.goto("/app/merchant");
  await merchant.getByText("New recurring schedule").click();
  const rec = merchant.locator("form", { has: merchant.getByRole("button", { name: "Save schedule" }) });
  await rec.getByLabel("Name", { exact: true }).fill("Morning books");
  for (const d of ["Sun", "Sat"]) await rec.getByLabel(d, { exact: true }).check();
  await rec.getByLabel("Starts on").fill(localTime(0).slice(0, 10));
  await rec.getByLabel("Pickup address").fill("1100 S Alamo St"); await rec.getByLabel("Pickup ZIP").fill("78210");
  await rec.getByLabel("Drop-off address").fill("6000 Broadway"); await rec.getByLabel("Drop-off ZIP").fill("78209");
  await rec.getByLabel("Recipient", { exact: true }).fill("Reading Club"); await rec.getByLabel("Recipient phone").fill("+1 210 555 0143");
  await rec.getByRole("button", { name: "Save schedule" }).click(); await expect(flash(merchant)).toContainText("saved");
  const told = section(merchant, "Updates").getByText(/Morning books for .* is priced at \$\d+/).first();   // before noon there are two: today and tomorrow
  await expect(async () => { await merchant.goto("/app/merchant"); await expect(told).toBeVisible({ timeout: 1000 });
    await expect(merchant.locator("tr", { hasText: "quoted" }).first()).toBeVisible({ timeout: 1000 }); }).toPass({ timeout: 40_000 });
  await merchant.locator("tr", { hasText: "quoted" }).first().getByRole("button", { name: "Confirm" }).click();
  await expect(flash(merchant)).toContainText("confirmed");
  await merchant.getByLabel("Skip on").fill(localTime(24 * 5).slice(0, 10)); await merchant.getByLabel("Why skip").fill("closed for inventory");
  await merchant.getByRole("button", { name: "Skip date" }).click(); await expect(section(merchant, "Recurring deliveries")).toContainText("closed for inventory");
  await merchant.setViewportSize({ width: 390, height: 844 });
  expect((await merchant.getByLabel("Why skip").boundingBox())!.width).toBeGreaterThan(180);   // was squeezed to 11-32px on a phone
  await usable(merchant, "merchant-phone");

  // help
  await merchant.getByLabel("Message").fill("Can we move Friday to the afternoon?");
  await merchant.getByRole("button", { name: "Ask support" }).click(); await expect(flash(merchant)).toContainText("Request sent");
  await hq.goto("/app/ops");
  await hq.getByLabel("Reply").fill("Yes, moved to 2 pm."); await hq.getByRole("button", { name: "Send reply" }).click();
  await merchant.goto("/app/merchant");
  await expect(section(merchant, "Help")).toContainText("Yes, moved to 2 pm.");

  // a person without a business asks for a delivery, and operations takes it on
  await stranger.goto("/app/customer");
  await stranger.getByLabel("Pickup address").fill("300 Alamo Plaza"); await stranger.getByLabel("Pickup ZIP").fill("78205");
  await stranger.getByLabel("Drop-off address").fill("6000 Broadway"); await stranger.getByLabel("Drop-off ZIP").fill("78209");
  await stranger.getByLabel("Recipient", { exact: true }).fill("Grandma"); await stranger.getByLabel("Recipient phone").fill("+1 210 555 0144");
  await stranger.getByRole("button", { name: "Request quote" }).click(); await expect(flash(stranger)).toContainText("Quoted");
  await hq.goto("/app/ops");
  const ask = () => section(hq, "Customer requests").locator("tr", { hasText: "Grandma" });
  await ask().getByRole("button", { name: "Confirm" }).click(); await expect(flash(hq)).toContainText("confirmed");
  await ask().getByRole("button", { name: "Mark ready" }).click(); await expect(flash(hq)).toContainText("it can be planned now");
  await stranger.reload(); await expect(stranger.locator("tr", { hasText: "6000 Broadway" })).toContainText("ready for pickup");
});

test("that evening: the system suggests, a person decides, and a declined route reaches the next courier", async ({ browser }) => {
  test.setTimeout(220_000);
  const ideas = section(hq, "Suggestions");
  const seen = (text: string | RegExp) => expect(async () => { await hq.goto("/app/ops"); await expect(ideas).toContainText(text, { timeout: 1000 }); }).toPass({ timeout: 40_000 });
  // the order that became ready is suggested for planning; one click plans it
  await seen(/Plan 1 waiting order/);
  await usable(hq, "suggestions-phone");
  await ideas.getByRole("button", { name: "Plan now" }).click(); await expect(flash(hq)).toContainText("Planned 1 route(s) covering 1 order(s)");
  await expect(hq.getByRole("heading", { name: "Suggestions" })).toHaveCount(0);
  await hq.getByRole("button", { name: /^Offer$/ }).first().click(); await expect(flash(hq)).toContainText("Offered to 1 courier(s)");

  // the only courier declines: nobody is asked twice, and the screen says so
  await courier.goto("/app/courier");
  await courier.getByPlaceholder("reason (optional)").fill("done for today"); await courier.getByRole("button", { name: "Decline" }).click();
  await seen("1 courier(s) declined it"); await expect(ideas).toContainText("still needs a courier");
  await ideas.getByRole("button", { name: "Try again" }).click(); await expect(flash(hq)).toContainText(/Nobody can take this route right now \(.*already asked for this route/);
  await expect(ideas).toContainText("still needs a courier");

  // a second courier joins; the same suggestion now reaches them and they take it
  const second = await onboardCourier(browser, "dee@couriers.test", "Dee Park");
  await hq.goto("/app/ops"); await ideas.getByRole("button", { name: "Try again" }).click(); await expect(flash(hq)).toContainText("Offered to 1 courier(s)");
  await courier.goto("/app/courier"); await expect(courier.getByRole("button", { name: "Accept" })).toHaveCount(0);
  await second.goto("/app/courier"); await second.getByRole("button", { name: "Accept" }).click(); await expect(flash(second)).toContainText("Route accepted");
  await hq.goto("/app/ops"); await expect(hq.getByRole("heading", { name: "Suggestions" })).toHaveCount(0);
  await hq.goto("/app/agents"); await expect(hq.getByRole("row").filter({ hasText: "dispatch.recommend" }).first()).toContainText("succeeded");

  // the founder can see that every background job works
  await hq.goto("/app/health"); await expect(section(hq, "Background jobs")).toContainText(/All \d+ jobs are working/);
  await usable(hq, "health-phone");
  // when a second worker's job breaks and the service was down for a while, the same page says so in words
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  try {
    const report = (error: string | null) => db.query("select public.record_worker_timers('worker.standby', $1)", [JSON.stringify([{ timer: "expire_offers", error }])]);
    for (let i = 0; i < 3; i++) await report("canceling statement due to lock timeout");
    await db.query("update app_private.worker_timers set failing_since = now() - interval '5 minutes' where worker_id = 'worker.standby'");
    await db.query("insert into app_private.worker_outages (started_at, ended_at, worker_id) values (now() - interval '5 hours', now() - interval '1 minute', 'worker.standby')");
    await hq.reload();
    const jobs = section(hq, "Background jobs");
    await expect(jobs.getByRole("row").filter({ hasText: "expire offers" })).toContainText("lock timeout");
    await expect(jobs).toContainText("5.0 h");
    await usable(hq, "health-failing-phone");
    await jobs.screenshot({ path: `${process.env.LAUNCH_SHOTS ?? "test-results"}/health-jobs.png` });
    await expect(async () => { await hq.goto("/app/hq"); await expect(hq.getByText("Background job expire offers keeps failing").first()).toBeVisible({ timeout: 1000 }); }).toPass({ timeout: 75_000 });
    await report(null);
    await hq.goto("/app/health"); await expect(jobs).toContainText(/All \d+ jobs are working/);
  } finally { await db.end(); }
  crew.push(second);                                                                     // keeps an accepted route that has not started
});

test("the connected day: updates, automatic dispatch, card payment, screening and payout, each turned on by the owner", async ({ browser }) => {
  test.setTimeout(240_000);
  type Message = { channel: string; to: string; text: string };
  const messages = async (to: string) => ((await (await hq.request.get(`${process.env.LAUNCH_FAKE_URL}/messages`)).json()) as Message[]).filter((m) => m.to === to);
  const until = (what: () => Promise<void>, timeout = 45_000) => expect(what).toPass({ timeout });

  // nothing has left the app so far, and the merchant was offered nothing that is off
  expect(await messages("founder@example.test")).toEqual([]);
  await merchant.goto("/app/merchant"); await expect(merchant.getByLabel("Recipient email for updates (optional)")).toHaveCount(0);

  const turn = async (name: string) => {
    await hq.goto("/app/settings"); await hq.getByLabel(`Reason for ${name}`).fill("launch rehearsal");
    await hq.getByRole("button", { name: `Turn on ${name}` }).click(); await expect(flash(hq)).toContainText("turned on");
  };
  for (const s of ["Alerts outside the app", "Delivery updates to recipients", "Card payment of invoices (test)", "Courier screening (test)", "Courier payouts (test)"]) await turn(s);
  const contact = section(hq, "On-call contact");
  await contact.getByLabel("Email").fill("founder@example.test"); await contact.getByLabel("Mobile number").fill("(210) 555-0150"); await contact.getByRole("button", { name: "Save contact" }).click(); await expect(flash(hq)).toContainText("On-call contact saved");
  await hq.getByRole("button", { name: "Send a test message" }).click(); await expect(flash(hq)).toContainText("Test message queued");
  // yesterday's outage (above) is a real alert and goes to the same contact, before or after the test message: each arrives exactly once on each channel
  await until(async () => { for (const to of ["founder@example.test", "+12105550150"]) { const got = (await messages(to)).map((m) => m.text);
    for (const what of ["This is a test", "Background processing was down"]) expect(got.filter((t) => t.includes(what))).toHaveLength(1); expect(got).toHaveLength(2); } }, 75_000);
  const limits = section(hq, "Limits for automatic dispatch");
  await limits.getByLabel("From").fill("00:00"); await limits.getByLabel("Until").fill("23:59"); await limits.getByLabel("Reason for the limits").fill("launch rehearsal"); await limits.getByRole("button", { name: "Save limits" }).click(); await expect(flash(hq)).toContainText("Limits saved");
  await usable(hq, "switches-phone");
  if (process.env.LAUNCH_SHOTS) await section(hq, "Automatic work and connections").screenshot({ path: `${process.env.LAUNCH_SHOTS}/switches.png` });

  // two deliveries to one street; the recipient of the first agreed to hear about it
  for (const ref of ["L-010", "L-011"]) {
    await merchant.goto("/app/merchant");
    const f = merchant.locator("form", { has: merchant.getByRole("button", { name: "Create & quote" }) });
    await f.getByLabel("Reference").fill(ref); await f.getByLabel("Pickup address").fill("1100 S Alamo St"); await f.getByLabel("Pickup ZIP").fill("78210");
    await f.getByLabel("Drop-off address").fill("6000 Broadway"); await f.getByLabel("Drop-off ZIP").fill("78209"); await f.getByLabel("Recipient", { exact: true }).fill("Ines R"); await f.getByLabel("Recipient phone").fill("+1 210 555 0166");
    if (ref === "L-010") {
      await f.getByLabel("Recipient email for updates (optional)").fill("ines@example.test"); await f.getByLabel("Text updates to their phone").check();
      await f.getByLabel("The recipient agreed to get updates").check(); await usable(merchant, "merchant-updates-phone");
      if (process.env.LAUNCH_SHOTS) await f.screenshot({ path: `${process.env.LAUNCH_SHOTS}/new-delivery.png` });
    }
    await f.getByRole("button", { name: "Create & quote" }).click(); await expect(flash(merchant)).toContainText(/quoted at/); await expect(flash(merchant)).not.toContainText("were not saved");
    const row = merchant.locator("tr", { hasText: ref });
    await row.getByRole("button", { name: "Confirm" }).click(); await expect(flash(merchant)).toContainText("confirmed");
    await row.getByRole("button", { name: "Mark ready" }).click(); await expect(flash(merchant)).toContainText("ready for pickup");
  }
  await until(async () => expect((await messages("ines@example.test")).map((m) => m.text).join()).toContain("is booked"));
  const link = /http\S+\/track\/[0-9a-f]{48}/.exec((await messages("ines@example.test"))[0]!.text)![0];

  // nobody in operations clicks: the offer reaches a courier by itself
  await turn("Automatic dispatch");
  await until(async () => { await courier.goto("/app/courier"); await expect(courier.getByRole("button", { name: "Accept" })).toBeVisible({ timeout: 1000 }); });
  await hq.goto("/app/ops"); await expect(hq.getByText(/1 of 12 automatic offers used this hour/)).toBeVisible(); await usable(hq, "automatic-phone");
  await hq.getByLabel("Why stop").fill("rehearsal is over"); await hq.getByRole("button", { name: "Stop automatic dispatch" }).click(); await expect(hq.getByText("Automatic dispatch is on")).toHaveCount(0);
  await courier.getByRole("button", { name: "Accept" }).click(); await expect(flash(courier)).toContainText("Route accepted");
  // the route on the courier's screen, one action at a time, until nothing is left
  const route = section(courier, "Active route");
  const press = async (name: string) => { const b = route.getByRole("button", { name, exact: true }).first(); if (!(await b.count())) return false; await b.click(); await expect(flash(courier)).toContainText(`Marked ${name}.`); return true; };
  for (const ref of ["L-010", "L-011"]) {
    await route.getByRole("row").filter({ hasText: "arrived pickup" }).filter({ hasText: ref }).getByRole("button", { name: "arrived pickup" }).click(); await expect(flash(courier)).toContainText("Marked arrived pickup.");
    await route.getByPlaceholder("scan / reference").first().fill(ref); await route.getByRole("button", { name: "Scan" }).first().click(); await expect(flash(courier)).toContainText("pickup scan recorded");
    await press("picked up");
  }
  for (const ref of ["L-010", "L-011"]) {
    const stop = () => route.getByRole("row").filter({ hasText: ref }).filter({ hasText: "Drop-off" });
    for (const s of ["in transit", "arrived dropoff"]) { await stop().getByRole("button", { name: s, exact: true }).click(); await expect(flash(courier)).toContainText(`Marked ${s}.`); }
    const photo = stop().locator("form", { has: courier.getByRole("button", { name: "Photo", exact: true }) });
    await photo.locator('input[type="file"]').setInputFiles({ name: "door.png", mimeType: "image/png", buffer: PNG }); await photo.getByRole("button", { name: "Photo", exact: true }).click(); await expect(flash(courier)).toContainText("delivery photo recorded");
    await stop().getByRole("button", { name: "delivered", exact: true }).click(); await expect(flash(courier)).toContainText("Marked delivered.");
  }

  // the recipient follows the link they were sent, and then wants no more
  await until(async () => expect((await messages("ines@example.test")).map((m) => m.text.split("\n")[0])).toEqual([expect.stringContaining("booked"), expect.stringContaining("on its way"), expect.stringContaining("arrived")]));
  const ines = await (await browser.newContext()).newPage(); await ines.goto(link);
  await usable(ines, "track-updates-phone");
  await ines.getByRole("button", { name: "Stop these messages" }).click(); await expect(flash(ines)).toContainText("will not get more messages"); await expect(ines.getByRole("button", { name: "Stop these messages" })).toHaveCount(0);

  // the courier is screened with made-up details and sets up where pay goes, both on the provider's own pages
  await courier.goto("/app/courier");
  const screening = section(courier, "Screening");
  await screening.getByLabel(/I consent/).check(); await screening.getByRole("button", { name: "Request screening" }).click(); await expect(flash(courier)).toContainText("Consent recorded");
  await screening.getByRole("button", { name: "Continue screening (test)" }).click();
  await courier.getByRole("button", { name: "Complete" }).click(); await courier.getByRole("link", { name: "Back to Ziplogistics" }).click();
  await expect(screening).toContainText("test clear"); await expect(screening).toContainText("not a background check");
  const applicants = (await (await hq.request.get(`${process.env.LAUNCH_FAKE_URL}/applicants`)).json()) as string[]; expect(applicants).toHaveLength(1); expect(applicants[0]).toMatch(/^applicant-/);
  const payouts = section(courier, "Payouts");
  await payouts.getByRole("button", { name: "Set up payouts (test)" }).click();
  await courier.getByRole("button", { name: "Complete" }).click(); await courier.getByRole("link", { name: "Back to Ziplogistics" }).click();
  await expect(payouts).toContainText("Your payout account is ready"); await usable(courier, "courier-connected-phone");

  // finance: settle, invoice, and the merchant pays by card
  await hq.goto("/app/finance");
  await hq.getByRole("button", { name: "Run batch" }).click(); await expect(flash(hq)).toContainText("created");
  await section(hq, "Merchant invoices").locator("select[name=org]").selectOption({ label: "Southtown Books" }); await hq.getByRole("button", { name: "Issue invoice" }).click(); await expect(flash(hq)).toContainText(/Invoice INV-\S+ issued/);
  await merchant.goto("/app/merchant"); await usable(merchant, "merchant-invoice-phone");
  await merchant.getByRole("button", { name: /^Pay INV-.* by card \(test\)$/ }).click();
  await merchant.getByRole("button", { name: "Complete" }).click(); await merchant.getByRole("link", { name: "Back to Ziplogistics" }).click();
  await expect(merchant).toHaveURL(/\/app\/merchant/); await expect(merchant.locator("tr", { hasText: /INV-/ })).toContainText("paid"); await expect(merchant.getByRole("button", { name: /^Pay INV-/ })).toHaveCount(0);
  await hq.goto("/app/finance"); await expect(hq.getByText("balanced", { exact: true })).toBeVisible();

  // a person approves the courier's pay; the provider says when it is paid
  const queue = section(hq, "Courier & fleet payouts").locator("tr", { hasText: "Cora Diaz" });
  await until(async () => { await hq.goto("/app/finance"); await expect(queue.getByRole("button", { name: /^(Approve|Release hold)$/ }).first()).toBeVisible({ timeout: 1000 }); });
  if (await queue.getByRole("button", { name: "Release hold" }).count()) { await queue.getByRole("button", { name: "Release hold" }).first().click(); await expect(flash(hq)).toContainText("Hold released"); }
  await queue.getByRole("button", { name: "Approve" }).first().click(); await expect(flash(hq)).toContainText("approved");
  await until(async () => { await courier.goto("/app/courier"); await expect(payouts.locator("tr", { hasText: "paid" })).toBeVisible({ timeout: 1000 }); });

  // what supports each readiness item is listed, and the decision stays with a person
  await hq.goto("/app/readiness"); await hq.getByText("What supports this").first().click(); await expect(hq.getByText("tests/db/20_b02_closure.sql").first()).toBeVisible(); await usable(hq, "readiness-phone");
  // the outside check: only with its key, and everything is running
  const up = await hq.request.get("/api/uptime", { headers: { authorization: "Bearer launch-uptime-key-0000000000000000" } });
  expect([up.status(), await up.json()]).toMatchObject([200, { ok: true }]); expect((await hq.request.get("/api/uptime")).status()).toBe(404);
  await ines.context().close();
});

test("two busy days: too few couriers, times that can be kept, a shop that sends its own orders, and the week in numbers", async ({ browser }) => {
  test.setTimeout(240_000);
  const fake = process.env.LAUNCH_FAKE_URL!, until = (what: () => Promise<void>, timeout = 75_000) => expect(what).toPass({ timeout });
  const turn = async (name: string) => { await hq.goto("/app/settings"); await hq.getByLabel(`Reason for ${name}`).fill("launch rehearsal"); await hq.getByRole("button", { name: `Turn on ${name}` }).click(); await expect(flash(hq)).toContainText("turned on"); };

  // the owner connects the shop; before the switch there is nothing to press
  await merchant.goto("/app/connect"); await expect(merchant.getByText("Connections are not switched on yet")).toBeVisible(); await expect(merchant.getByRole("button", { name: "Make a key" })).toHaveCount(0);
  for (const s of ["Delivery times we can keep", "Act before an order is late", "Merchants’ own systems", "Delivery updates to merchants’ systems", "Weekly report by email"]) await turn(s);
  await merchant.goto("/app/connect"); await merchant.getByLabel("What is it for").fill("Web shop"); await merchant.getByRole("button", { name: "Make a key" }).click();
  const key = (await merchant.getByTestId("secret").textContent())!; expect(key).toMatch(/^rgk_/);
  await merchant.getByLabel("Address for updates").fill(`${fake}/shop`); await merchant.getByRole("button", { name: "Save address" }).click(); await expect(flash(merchant)).toContainText("Address saved"); await expect(merchant.getByText(key)).toHaveCount(0);
  await merchant.getByRole("button", { name: "Show signing secret" }).click(); const secret = (await merchant.getByTestId("secret").textContent())!;
  await usable(merchant, "connect-phone"); if (process.env.LAUNCH_SHOTS) await merchant.screenshot({ path: `${process.env.LAUNCH_SHOTS}/connect.png`, fullPage: true });
  type Sent = { order: { id: string; status: string; reference: string; window_start: string; window_end: string }; warnings: { code: string; message: string }[]; free_times?: { start: string; end: string }[] };
  const shop = async (path: string, data?: object) => { const r = await hq.request.fetch(`/api/v1/${path}`, { method: data ? "POST" : "GET", headers: { authorization: `Bearer ${key}` }, data }); return { http: r.status(), ...(await r.json()) as Sent }; };
  const told = async () => ((await (await hq.request.get(`${fake}/hooks`)).json()) as { signature: string; raw: string }[]).map((h) => { const [, t, v] = /^t=(\d+),v1=(\w+)$/.exec(h.signature)!;
    expect(v).toBe(createHmac("sha256", secret).update(`${t}.${h.raw}`).digest("hex")); return JSON.parse(h.raw) as { event: string; data: { reference?: string; status?: string } }; });
  const order = (reference: string, window: { start: string; end: string }, ready = false) => ({ reference, pickup: { address: "1100 S Alamo St", zip: "78210" }, dropoff: { address: "6000 Broadway", zip: "78209", name: "Walk-in", phone: "+12105550199" }, window, confirm_up_to_cents: 5000, ready });

  // the day after tomorrow (the standing morning order is on tomorrow's list): operations sees an empty afternoon and opens one place; one courier takes it
  const day = localTime(48).slice(0, 10);
  const offer = async () => { await hq.goto(`/app/hours?day=${day}`); await hq.getByLabel("From", { exact: true }).fill("12:00"); await hq.getByLabel("Until").fill("16:00"); await hq.getByRole("button", { name: "Open shift" }).click(); await expect(flash(hq)).toContainText("Shift opened"); };
  await offer(); await courier.goto("/app/courier"); await usable(courier, "shifts-phone");
  await courier.getByRole("button", { name: /^Take .*12:00 PM to 4:00 PM$/ }).click(); await expect(flash(courier)).toBeVisible(); await expect(section(courier, "Hours that need couriers")).toContainText("yours");

  // the shop sends more than that courier can do: each order is booked for a time that can be kept, or not at all
  const sel = await hq.evaluate((d) => { const at = (h: number) => { for (const z of ["-06:00", "-05:00"]) { const t = new Date(`${d}T${h}:00:00${z}`); if (Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(t)) === h) return t.toISOString(); } throw new Error("no time"); }; return [at(12), at(14), at(16)]; }, day);
  const [noon, two, four] = sel as [string, string, string];
  for (let i = 1; i <= 3; i++) { const r = await shop("orders", order(`S-10${i}`, { start: noon, end: two })); expect(r).toMatchObject({ http: 201, warnings: [], order: { status: "confirmed" } }); }
  for (let i = 4; i <= 6; i++) {
    const r = await shop("orders", order(`S-10${i}`, { start: noon, end: two })); expect(r.order.status).toBe("quoted"); expect(r.warnings[0]!.message).toContain("that time is full");
    const t = r.free_times!.find((x) => x.start >= noon && x.end <= four)!; expect(t.start > noon).toBe(true);
    expect((await shop(`orders/${r.order.id}`, { action: "move", ...t })).http).toBe(200); expect(await shop(`orders/${r.order.id}`, { action: "confirm", up_to_cents: 5000 })).toMatchObject({ http: 200, order: { status: "confirmed" } });
  }
  const over = await shop("orders", order("S-107", { start: noon, end: two })); expect(over.order.status).toBe("quoted"); expect((over.free_times ?? []).filter((x) => x.start >= noon && x.end <= four)).toEqual([]);
  // operations sees six booked, opens a second place, another courier takes it, and the merchant books the seventh on the screen
  await hq.goto(`/app/hours?day=${day}`); const need = hq.getByRole("region", { name: "Table: Couriers needed" }); await expect(need.getByRole("row").filter({ hasText: "12:00 PM to 2:00 PM" })).toContainText("covered"); await usable(hq, "hours-phone");
  if (process.env.LAUNCH_SHOTS) await hq.screenshot({ path: `${process.env.LAUNCH_SHOTS}/hours.png`, fullPage: true });
  const third = await onboardCourier(browser, "eli@couriers.test", "Eli Ruiz"); await offer();
  await third.goto("/app/courier"); await third.getByRole("button", { name: /^Take .*12:00 PM to 4:00 PM$/ }).click(); await expect(flash(third)).toBeVisible();
  await hq.goto(`/app/hours?day=${day}`); await expect(hq.getByRole("region", { name: "Table: Shifts" })).toContainText(/2 of 2.*Cora Diaz, Eli Ruiz/); 
  // the standing morning order has nobody yet: one press opens what is missing, and then there is nothing left to press
  await hq.getByRole("button", { name: /^Open the missing places/ }).click(); await expect(flash(hq)).toContainText("place(s) opened"); await expect(hq.getByRole("button", { name: /^Open the missing places/ })).toHaveCount(0);
  await merchant.goto("/app/merchant"); const seventh = merchant.locator("tr", { hasText: "S-107" }); await usable(merchant, "merchant-times-phone");
  await seventh.getByLabel("Another delivery time").selectOption({ value: `${day}T12:00/${day}T14:00` }); await seventh.getByRole("button", { name: "Book this time" }).click(); await expect(flash(merchant)).toBeVisible(); await expect(seventh).toContainText("confirmed");

  // today: a promised order without a courier is named before it is late, and one press finds a courier
  const soon = { start: new Date().toISOString(), end: new Date(Date.now() + 64 * 60e3).toISOString() };
  const rush = await shop("orders", order("S-201", soon, true)); expect(rush).toMatchObject({ warnings: [], order: { status: "ready_for_pickup" } });
  await until(async () => { await hq.goto("/app/ops"); await expect(section(hq, "May be late").getByRole("row").filter({ hasText: "S-201" })).toContainText("No courier yet", { timeout: 1000 }); });
  await usable(hq, "late-phone");
  await section(hq, "May be late").getByRole("row").filter({ hasText: "S-201" }).getByRole("button", { name: "Plan for free couriers" }).click(); await expect(flash(hq)).toContainText("1 offered and held");
  let driver = courier;
  await until(async () => { for (const c of [courier, third]) { await c.goto("/app/courier"); if (await c.getByRole("button", { name: "Accept" }).count()) { driver = c; return; } } throw new Error("no offer yet"); });
  await driver.getByRole("button", { name: "Accept" }).first().click(); await expect(flash(driver)).toContainText("Route accepted");
  await until(async () => { await hq.goto("/app/ops"); await expect(hq.getByRole("heading", { name: "May be late" })).toHaveCount(0, { timeout: 1000 }); });
  const active = section(driver, "Active route"), mark = async (name: string) => { await active.getByRole("button", { name, exact: true }).first().click(); await expect(flash(driver)).toContainText(`Marked ${name}.`); };
  await mark("arrived pickup"); await active.getByPlaceholder("scan / reference").first().fill("S-201"); await active.getByRole("button", { name: "Scan" }).first().click(); await expect(flash(driver)).toContainText("pickup scan recorded");
  for (const s of ["picked up", "in transit", "arrived dropoff"]) await mark(s);
  const photo = active.locator("form", { has: driver.getByRole("button", { name: "Photo", exact: true }) }).first();
  await photo.locator('input[type="file"]').setInputFiles({ name: "door.png", mimeType: "image/png", buffer: PNG }); await photo.getByRole("button", { name: "Photo", exact: true }).click(); await expect(flash(driver)).toContainText("delivery photo recorded"); await mark("delivered");

  // the shop heard every step, signed and in order, and can ask for itself
  await until(async () => expect((await told()).filter((h) => h.data.reference === "S-201").map((h) => h.data.status)).toEqual(expect.arrayContaining(["confirmed", "ready_for_pickup", "assigned", "picked_up", "delivered"])));
  const heard = (await told()).filter((h) => h.data.reference === "S-201").map((h) => h.data.status); expect(heard.indexOf("delivered")).toBe(heard.length - 1); expect(new Set(heard).size).toBe(heard.length);
  expect((await shop(`orders/${rush.order.id}`)).order.status).toBe("delivered");

  // STOP by text is believed when the text provider signed it
  const fields = { AccountSid: "ACtest", Body: "STOP", From: "+12105550166" }, url = new URL("/api/webhooks/twilio", hq.url()).href, sign = createHmac("sha1", "test").update(url + Object.entries(fields).sort().map(([k, v]) => k + v).join("")).digest("base64");
  expect((await hq.request.post(url, { form: fields, headers: { "x-twilio-signature": "no" } })).status()).toBe(403); expect((await hq.request.post(url, { form: fields, headers: { "x-twilio-signature": sign } })).status()).toBe(200);

  // finance compares with the payment provider's own list; the week is there with its targets
  await hq.goto("/app/finance"); await hq.getByRole("button", { name: "Reconcile with provider" }).click(); await expect(flash(hq)).toContainText(/[1-9]\d* pulled, .* 0 finding\(s\)/);
  await hq.getByRole("link", { name: "Weekly report" }).first().click(); await hq.getByRole("link", { name: "This week" }).click();
  const goals = section(hq, "Against the targets"); await expect(goals).toContainText("Target 95%"); await expect(section(hq, "Volume")).toContainText("Delivered"); await usable(hq, "week-phone");
  if (process.env.LAUNCH_SHOTS) await hq.screenshot({ path: `${process.env.LAUNCH_SHOTS}/week.png`, fullPage: true });

  // a key that is turned off stops at once
  await merchant.goto("/app/connect"); await expect(merchant.getByRole("region", { name: "Table: Latest updates" })).toContainText("delivered"); await merchant.getByRole("button", { name: "Turn off Web shop" }).click(); await expect(flash(merchant)).toContainText("Key turned off");
  expect((await hq.request.get("/api/v1/orders", { headers: { authorization: `Bearer ${key}` } })).status()).toBe(401);
  crew.push(third);
});

test("a pilot week in one evening: a new shop signs up, a pickup is late, an order joins a route, a courier breaks down, and too many orders arrive", async ({ browser }) => {
  test.setTimeout(240_000);
  const until = (what: () => Promise<void>, timeout = 75_000) => expect(what).toPass({ timeout });
  const shot = async (p: Page, name: string) => { if (process.env.LAUNCH_SHOTS) await p.screenshot({ path: `${process.env.LAUNCH_SHOTS}/${name}.png`, fullPage: true }); };
  const settings = async (name: string, on = true) => { await hq.goto("/app/settings"); await hq.getByLabel(`Reason for ${name}`).fill("pilot week rehearsal"); await hq.getByRole("button", { name: `Turn ${on ? "on" : "off"} ${name}` }).click(); await expect(flash(hq)).toContainText(on ? "turned on" : "turned off"); };
  const PROMISE = "Delivery times we can keep";
  await hq.goto("/app/settings"); if (await hq.getByRole("button", { name: `Turn on ${PROMISE}` }).count()) await settings(PROMISE);

  // a shop finds us, checks its area, sees prices and applies; until the owner opens it, the page does not exist for visitors
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto("/apply"); await expect(visitor).toHaveURL(/\/(?:#interest)?$/); await expect(visitor.getByRole("link", { name: "Apply as a merchant" })).toHaveCount(0);
  for (const s of ["One more order on an accepted route", "Prices by delivery time", "Live arrival times", "Is the parcel ready?", "Merchant sign-up", "Limits that pause new orders"]) await settings(s);
  await shot(hq, "settings-pilot");
  await visitor.goto("/"); await visitor.getByRole("link", { name: "Apply as a merchant" }).click();
  await visitor.getByLabel("ZIP code of your shop").fill("78299"); await visitor.getByRole("button", { name: "Check" }).click(); await expect(visitor.getByText("We do not collect in 78299 yet")).toBeVisible();
  await visitor.getByLabel("ZIP code of your shop").fill("78205"); await visitor.getByRole("button", { name: "Check" }).click(); await expect(visitor.getByRole("table", { name: "Sample prices" })).toContainText(/10 miles\s*\$\d+\.\d\d/);
  await usable(visitor, "apply-phone"); await shot(visitor, "apply");
  await visitor.getByLabel("Business name").fill("Plaza Flowers"); await visitor.getByLabel(/^Pickup address/).fill("300 Alamo Plaza"); await visitor.getByLabel("Your name").fill("Flor Vega"); await visitor.getByLabel("Phone").fill("+1 210 555 0171");
  await visitor.getByLabel("Email").fill("flor@plaza.test"); await visitor.getByLabel(/^You may contact me/).check(); await visitor.getByRole("button", { name: "Apply", exact: true }).click(); await expect(flash(visitor)).toContainText("We have your application"); await visitor.context().close();
  await hq.goto("/app/crm"); await usable(hq, "applications-phone"); await shot(hq, "applications");
  await hq.getByLabel("What you checked at Plaza Flowers").fill("called them, permit seen"); await section(hq, "Applications").getByRole("button", { name: "Approve" }).click(); await expect(flash(hq)).toContainText("Approved");
  const flowers = await person(browser, "flor@plaza.test", await linkIn(hq)); await join(flowers); await expect(flowers.getByRole("heading", { level: 1 })).toHaveText("Plaza Flowers");

  // the morning: the owner looks at the day and decides
  const fay = await onboardCourier(browser, "fay@couriers.test", "Fay Lopez"), tomorrow = localTime(24).slice(0, 10);
  await fay.getByLabel("Start", { exact: true }).fill(`${tomorrow}T08:00`); await fay.getByLabel("End", { exact: true }).fill(`${tomorrow}T20:00`); await fay.getByRole("button", { name: "Add window" }).click(); await expect(flash(fay)).toContainText("Availability added");
  await hq.goto("/app/pilot"); await expect(section(hq, "Checks").getByRole("listitem")).toHaveCount(8); await hq.getByLabel("Note").fill("rehearsal: no backup operator today, the founder is here all day"); await hq.getByRole("button", { name: "Go today" }).click();
  await expect(flash(hq)).toContainText("Today is a go"); await usable(hq, "pilot-phone"); await shot(hq, "pilot");

  // a wide time costs less than a tight one, and the shop sees that before it books
  const book = async (page: Page, ref: string, from: [string, string], time?: RegExp) => {
    await page.goto("/app/merchant"); const f = page.locator("form", { has: page.getByRole("button", { name: "Create & quote" }) });
    await f.getByLabel("Reference").fill(ref); await f.getByLabel("Pickup address").fill(from[0]); await f.getByLabel("Pickup ZIP").fill(from[1]); await f.getByLabel("Drop-off address").fill("6000 Broadway"); await f.getByLabel("Drop-off ZIP").fill("78209");
    await f.getByLabel("Recipient", { exact: true }).fill("Rosa M"); await f.getByLabel("Recipient phone").fill("+1 210 555 0142");
    if (time) { const s = f.getByLabel("Delivery time"); await s.selectOption({ label: (await s.locator("option").allTextContents()).find((x) => time.test(x))! }); }
    await f.getByRole("button", { name: "Create & quote" }).click(); await expect(flash(page)).toContainText(/quoted at \$/); return Number(/quoted at \$(\d+\.\d\d)/.exec((await flash(page).textContent())!)![1]);
  };
  const row = (page: Page, ref: string) => page.locator("tr", { hasText: ref }), SHOP: [string, string] = ["1100 S Alamo St", "78210"];
  await merchant.goto("/app/merchant"); await usable(merchant, "time-prices-phone");
  const wide = await book(merchant, "W-1", SHOP, /up to 10% less/), plain = await book(merchant, "W-2", SHOP, /[AP]M$/); expect(wide).toBeLessThan(plain);
  await settings(PROMISE, false);                                                                     // the rest happens now, without promised times

  // late merchant: the shop says it needs 25 more minutes, and the plan follows
  const release = async (page: Page, ref: string) => { await row(page, ref).getByRole("button", { name: "Confirm" }).click(); await expect(flash(page)).toContainText("confirmed"); await row(page, ref).getByRole("button", { name: "Mark ready" }).click(); await expect(flash(page)).toContainText("ready for pickup"); };
  for (const ref of ["W-3", "W-4"]) {                                                                  // one short trip alone would not pay for itself
    await book(merchant, ref, SHOP); await release(merchant, ref);
    await row(merchant, ref).getByLabel("When it is ready").selectOption({ label: "ready in 30 min" }); await row(merchant, ref).getByRole("button", { name: "Tell the courier" }).click(); await expect(row(merchant, ref)).toContainText("you said");
  }
  const plan = async (says: RegExp) => { await hq.goto("/app/ops"); await hq.getByRole("button", { name: "Plan for free couriers" }).first().click(); await expect(flash(hq)).toContainText("Capacity plan"); return says.test((await flash(hq).textContent())!); };
  // whoever has an accepted route that has not started is asked first; a no costs nothing and the order goes on to the next
  const saysNo = async () => { for (const c of crew) { await c.goto("/app/courier"); const no = c.getByRole("button", { name: "No, keep my route" }); if (await no.count()) { await no.click(); await expect(flash(c)).toContainText("Your route and your pay stay the same"); } } };
  const planUntil = async (done: () => Promise<boolean>) => { for (let i = 0; i < 5; i++) { if (await done()) return; await saysNo(); } throw new Error(`not planned: ${await flash(hq).textContent()}`); };
  await planUntil(() => plan(/[1-9] offered and held/));
  const offered = async (to: Page[]) => { let got = to[0]!; await until(async () => { for (const c of to) { await c.goto("/app/courier"); if (await c.getByRole("button", { name: "Accept" }).count()) { got = c; return; } } throw new Error("no offer yet"); }); return got; };
  let driver = await offered([courier, fay, ...crew]);
  await driver.getByRole("button", { name: "Accept" }).first().click(); await expect(flash(driver)).toContainText("Route accepted"); await expect(section(driver, "Active route")).toContainText("Ready at");

  // the new shop's first order fits that route: the courier is asked first, sees the pay, and says yes
  await book(flowers, "P-1", ["300 Alamo Plaza", "78205"]); await release(flowers, "P-1"); const ask = section(driver, "One more order for your route?");
  await planUntil(async () => { await plan(/./); await driver.goto("/app/courier"); return (await ask.count()) > 0; }); await expect(ask).toContainText(/\$\d+\.\d\d for the whole route, \$\d+\.\d\d more than now/); await usable(driver, "one-more-phone");
  await ask.getByRole("button", { name: "Yes, add it" }).click(); await expect(flash(driver)).toContainText("Your route and your pay are updated"); await expect(section(driver, "Active route")).toContainText("P-1");

  // the first parcel is on board; the recipient sees when it comes, and the courier's location stays with operations
  const active = section(driver, "Active route"), stop = (ref: string) => active.getByRole("row").filter({ hasText: ref });
  const mark = async (ref: string, name: string) => { await stop(ref).getByRole("button", { name, exact: true }).first().click(); await expect(flash(driver)).toContainText(`Marked ${name}.`); };
  await mark("P-1", "arrived pickup"); await stop("P-1").getByPlaceholder("scan / reference").first().fill("P-1"); await stop("P-1").getByRole("button", { name: "Scan" }).first().click(); await expect(flash(driver)).toContainText("pickup scan recorded");
  await mark("P-1", "picked up"); await mark("P-1", "in transit");
  await driver.context().grantPermissions(["geolocation"]); await driver.context().setGeolocation({ latitude: 29.4301, longitude: -98.4899 });
  await driver.getByRole("button", { name: "Share my location" }).click(); await expect(driver.getByText("Shared with operations")).toBeVisible(); await usable(driver, "route-live-phone"); await shot(driver, "route-live");
  await mark("W-3", "arrived pickup"); await expect(driver.getByRole("button", { name: "Stop sharing my location", pressed: true })).toBeVisible(); await expect(driver.getByText("Shared with operations")).toBeVisible();      // a marked step builds the page again and does not end it
  await flowers.goto("/app/merchant"); await row(flowers, "P-1").getByRole("button", { name: /tracking/i }).click(); const track = /\/track\/[0-9a-f]{48}/.exec((await flash(flowers).textContent())!)![0];
  const recipient = await (await browser.newContext()).newPage(); await recipient.goto(track); await expect(recipient.getByText(/Arriving around/)).toContainText("1 stop before you"); expect(await recipient.content()).not.toContain("29.430"); await usable(recipient, "arriving-phone");

  // flat tyre: the parcel on board goes to the other courier, the one still at the shop goes back to the list
  await driver.getByText("I cannot finish this route").click(); await driver.getByLabel("What happened").fill("flat tyre"); await driver.getByRole("button", { name: "Use where I am now" }).click(); await expect(driver.getByText("We have your place.")).toBeVisible();
  await driver.getByRole("button", { name: "Stop my route" }).click(); await expect(flash(driver)).toContainText(/You are paid \$\d+\.\d\d for what you did. Keep the parcels with you/); await expect(section(driver, "Hand over your parcels")).toBeVisible(); await usable(driver, "handover-phone");
  await recipient.reload(); await expect(recipient.getByText("Your parcel is changing to another courier")).toBeVisible();
  await hq.goto("/app/ops"); await expect(section(hq, "Routes that were stopped")).toContainText("flat tyre"); await expect(section(hq, "Routes that were stopped")).toContainText(/Cora Diaz|Fay Lopez|Dee Park|Eli Ruiz/); await usable(hq, "rescue-phone"); await shot(hq, "ops-rescue");
  const give = driver; driver = await offered([courier, fay, ...crew].filter((c) => c !== give));
  await driver.getByRole("button", { name: "Accept" }).first().click(); await expect(flash(driver)).toContainText("Route accepted"); await expect(section(driver, "Collect parcels from another courier")).toContainText("You meet"); await usable(driver, "collect-phone");
  const mine = section(driver, "Active route"), step = async (name: string) => { await mine.getByRole("button", { name, exact: true }).first().click(); await expect(flash(driver)).toContainText(`Marked ${name}.`); };
  await step("arrived pickup"); await mine.getByPlaceholder("scan / reference").first().fill("P-1"); await mine.getByRole("button", { name: "Scan" }).first().click(); await expect(flash(driver)).toContainText("pickup scan recorded");
  for (const s of ["picked up", "in transit", "arrived dropoff"]) await step(s);
  const photo = mine.locator("form", { has: driver.getByRole("button", { name: "Photo", exact: true }) }).first();
  await photo.locator('input[type="file"]').setInputFiles({ name: "door.png", mimeType: "image/png", buffer: PNG }); await photo.getByRole("button", { name: "Photo", exact: true }).click(); await expect(flash(driver)).toContainText("delivery photo recorded"); await step("delivered");
  await give.goto("/app/courier"); await expect(give.getByRole("heading", { name: "Hand over your parcels" })).toHaveCount(0);
  await flowers.goto("/app/merchant"); await expect(row(flowers, "P-1")).toContainText("delivered"); await merchant.goto("/app/merchant"); await expect(row(merchant, "W-3")).toContainText("ready for pickup"); await recipient.context().close();

  // too many orders: the limit pauses new ones by itself, says why, and the owner opens again with a reason
  await book(flowers, "P-2", ["300 Alamo Plaza", "78205"]); await release(flowers, "P-2");
  await hq.goto("/app/settings"); const limits = section(hq, "Limits that pause new orders"); await limits.getByLabel("Waiting for a courier, at most").fill("1"); await limits.getByLabel("Reason for the order limits").fill("small team tonight"); await limits.getByRole("button", { name: "Save order limits" }).click(); await expect(flash(hq)).toContainText("Limits saved");
  await until(async () => { await hq.goto("/app/pilot"); await expect(hq.getByText(/New orders are paused/)).toBeVisible({ timeout: 1000 }); }); await shot(hq, "pilot-paused");
  await expect(book(flowers, "P-3", ["300 Alamo Plaza", "78205"])).rejects.toThrow(); await expect(problem(flowers)).toContainText("new orders are paused");
  await hq.goto("/app/settings"); await limits.getByLabel("Waiting for a courier, at most").fill("20"); await limits.getByLabel("Reason for the order limits").fill("a third courier came"); await limits.getByRole("button", { name: "Save order limits" }).click(); await expect(flash(hq)).toContainText("Limits saved");
  await hq.goto("/app/pilot"); await hq.getByLabel("Note").fill("a third courier came in, both shops know the times"); await hq.getByRole("button", { name: "Go today" }).click(); await expect(flash(hq)).toContainText("Today is a go"); await expect(hq.getByText(/New orders are paused/)).toHaveCount(0);
  await book(flowers, "P-3", ["300 Alamo Plaza", "78205"]); await release(flowers, "P-3");

  // afterwards: what the real day says about the plan, and where the simulation says it can work
  await hq.goto("/app/week"); await expect(section(hq, /^Plan and real days/)).toContainText("Needs 30 stops"); await usable(hq, "learn-phone"); await shot(hq, "learn");
  await hq.goto("/app/simulator"); await expect(section(hq, "Where it can work")).toContainText("settings are on time"); await usable(hq, "break-even-phone"); await shot(hq, "break-even");
  await fay.context().close(); await flowers.context().close(); for (const c of crew) await c.context().close();
});

test("day three: a prospect becomes a merchant, orders are found with their proof, and access is managed", async ({ browser }) => {
  test.setTimeout(150_000);
  // the merchant opens a delivered order and sees the photo taken at the door
  await merchant.goto("/app/orders");
  await expect(merchant.getByRole("link", { name: "L-002" })).toBeVisible();
  await merchant.getByLabel("Reference, recipient or address").fill("l-001"); await merchant.getByLabel("Status").selectOption("delivered");
  await merchant.getByRole("button", { name: "Search" }).click();
  await expect(merchant).toHaveURL(/q=l-001/);
  await expect(merchant.getByRole("region", { name: "Table: Orders" }).getByRole("row")).toHaveCount(2);
  await usable(merchant, "orders-phone");
  await merchant.getByRole("link", { name: "L-001" }).click();
  const photo = merchant.getByRole("img", { name: "Delivery photo for order L-001" });
  await expect(photo).toBeVisible();
  await expect.poll(() => photo.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);     // the bytes arrive, not just a frame
  await expect(section(merchant, "History")).toContainText("delivered");
  await usable(merchant, "order-phone");
  const orderUrl = merchant.url(), photoUrl = new URL((await photo.getAttribute("src"))!, orderUrl).href;
  await merchant.goto("/app/orders?q=zzz"); await expect(merchant.getByText("No orders match.")).toBeVisible();

  // nobody else can: a stranger gets neither the page nor the picture, and the courier's list stays empty
  await stranger.goto(orderUrl); await expect(stranger.getByText("This workspace is not available to you")).toBeVisible();
  await stranger.goto(orderUrl.replace("/app/orders/", "/app/customer/orders/")); await expect(stranger.getByRole("heading", { name: "Order not found" })).toBeVisible();
  expect((await stranger.request.get(photoUrl)).status()).toBe(404);
  await courier.goto(orderUrl.replace("/app/orders/", "/app/customer/orders/")); await expect(courier.getByRole("heading", { name: "Order not found" })).toBeVisible();
  // a person who sent a package themselves follows it from their own page
  await stranger.goto("/app/customer"); await stranger.locator("tr", { hasText: "6000 Broadway" }).getByRole("link").click();
  await expect(section(stranger, "Details")).toContainText("Grandma"); await expect(section(stranger, "History")).toContainText("confirmed");
  await usable(stranger, "customer-order-phone");

  // HQ keeps a photo for a claim, and releases it
  await hq.goto(orderUrl);
  const proof = section(hq, "Proof");
  await proof.getByLabel("Why keep it longer").fill("claim opened by merchant"); await proof.getByRole("button", { name: "Place on hold" }).click();
  await expect(flash(hq)).toContainText("on hold"); await expect(proof).toContainText("claim opened by merchant");
  await proof.getByLabel("Why release it").fill("claim closed, no dispute"); await proof.getByRole("button", { name: "Release hold" }).click();
  await expect(flash(hq)).toContainText("Hold released");

  // a prospect, step by step, to a merchant that can be served
  await hq.goto("/app/crm");
  await hq.getByLabel("Business", { exact: true }).fill("Pearl Cakes"); await hq.getByLabel("Email", { exact: true }).fill("owner@pearlcakes.test");
  await hq.getByRole("button", { name: "Add", exact: true }).click(); await expect(flash(hq)).toContainText("Prospect added");
  await hq.getByRole("link", { name: "Pearl Cakes" }).click();
  const card = section(hq, "Pearl Cakes");
  await card.getByLabel("Date").fill(localTime(0).slice(0, 10)); await card.getByLabel(/^What they said/).fill("They deliver 12 cakes a day by themselves");
  await card.getByRole("button", { name: "Record interview held" }).click(); await expect(flash(hq)).toContainText("Interview held");
  await card.getByLabel(/^The need/).fill("No time to drive on Saturdays"); await card.getByRole("button", { name: "Record interested" }).click(); await expect(flash(hq)).toContainText("Interested");
  await card.getByLabel(/^Price per delivery/).fill("12.50"); await card.getByLabel("Accepted by").fill("Ana"); await card.getByLabel("Where the proof is kept").fill("email of today");
  await card.getByRole("button", { name: "Record price accepted" }).click(); await expect(card).toContainText("price: $12.50");
  await card.getByLabel("Signed document reference").fill("PC-001"); await card.getByLabel("Signed by").fill("Ana");
  await card.getByRole("button", { name: "Record commitment signed" }).click(); await expect(flash(hq)).toContainText("Commitment signed");
  await expect(card.getByRole("button", { name: "Record active merchant" })).toBeDisabled();
  await usable(hq, "prospect-phone");
  await card.getByRole("button", { name: "Create merchant account" }).click(); await expect(flash(hq)).toContainText("Merchant account created");
  const pearl = await person(browser, "owner@pearlcakes.test", await linkIn(hq)); await join(pearl);
  await card.getByRole("link", { name: "Agreed charges" }).click();
  const terms = section(hq, "Merchant agreements");
  await terms.getByLabel("Return they asked for or caused ($)").fill("7.25"); await terms.getByLabel("Where the signed agreement is kept").fill("PC-001");
  await terms.getByRole("button", { name: "Save agreement" }).click(); await expect(flash(hq)).toContainText("Agreement version 1");
  await expect(terms.locator("tr", { hasText: "Pearl Cakes" })).toContainText("$7.25");
  await hq.goto("/app/onboard");
  await entry("Pearl Cakes").getByLabel("What you checked for Pearl Cakes").fill("registration checked"); await entry("Pearl Cakes").getByRole("button", { name: "Record check" }).click(); await expect(flash(hq)).toContainText("Business approved");
  await hq.goto("/app/crm"); await hq.getByRole("link", { name: "Pearl Cakes" }).first().click();
  await expect(card).toContainText("Ready. The first delivery is still to come.");
  await card.getByRole("button", { name: "Record active merchant" }).click(); await expect(card).toContainText("Every step is recorded.");

  // people: a name and number, then access off and on
  await pearl.getByText("My account").click(); await pearl.getByRole("link", { name: "Account", exact: true }).click();
  await pearl.getByLabel("Name").fill("Ana Pearl"); await pearl.getByLabel("Phone").fill("+1 210 555 0177");
  await pearl.getByRole("button", { name: "Save profile" }).click(); await expect(flash(pearl)).toContainText("Profile saved");
  await usable(pearl, "account-phone");
  await hq.goto("/app/settings");
  await usable(hq, "settings-phone");
  await hq.getByLabel("Email address").fill("owner@pearlcakes.test"); await hq.getByRole("button", { name: "Find", exact: true }).click();
  const found = section(hq, "Find an account");
  await expect(found).toContainText("Ana Pearl"); await expect(found).toContainText("Pearl Cakes (owner)");
  await found.getByLabel("Reason").fill("payment dispute"); await found.getByRole("button", { name: "Suspend account" }).click(); await expect(flash(hq)).toContainText("Account suspended");
  await pearl.goto("/app/merchant"); await expect(pearl.getByText("Pearl Cakes")).toHaveCount(0);
  await hq.getByLabel("Email address").fill("owner@pearlcakes.test"); await hq.getByRole("button", { name: "Find", exact: true }).click();
  await found.getByLabel("Reason").fill("dispute settled"); await found.getByRole("button", { name: "Restore account" }).click(); await expect(flash(hq)).toContainText("Account restored");

  const row = section(hq, "Team").locator("tr", { hasText: "cora@couriers.test" });
  await row.getByLabel("Reason for cora@couriers.test").fill("lost phone"); await row.getByRole("button", { name: "Suspend access" }).click(); await expect(flash(hq)).toContainText("Access suspended");
  await courier.goto("/app/courier"); await expect(courier.getByText("This workspace is not available to you")).toBeVisible();
  await row.getByLabel("Reason for cora@couriers.test").fill("new phone set up"); await row.getByRole("button", { name: "Restore access" }).click(); await expect(flash(hq)).toContainText("Access restored");
  await courier.goto("/app/courier"); await expect(courier.getByText("eligible for offers")).toBeVisible();

  // support access is visible while it lasts; a pricing switch needs the version typed out
  const support = section(hq, "Merchant support access");
  await support.locator("select[name=org]").selectOption({ label: "Pearl Cakes" }); await support.getByLabel("Why").fill("help with the first order"); await support.getByRole("button", { name: "Open access" }).click();
  await expect(support).toContainText("help with the first order"); await support.getByRole("button", { name: "End now" }).click(); await expect(flash(hq)).toContainText("Access ended");
  const pay = section(hq, "Prices and courier pay");
  await expect(pay).toContainText("In force: pilot-courier-comp-v2");
  await pay.getByText("What would change").click(); await expect(pay).toContainText("min est net working hourly cents");
  await expect(pay).toContainText("Every single delivery would be held");        // the switch shows its cost before it happens
  await pay.getByLabel("Type the version to switch").fill("yes"); await pay.getByLabel(/I want this/).check(); await pay.getByRole("button", { name: "Put in force" }).click(); await expect(problem(hq)).toContainText("exactly");
  await pay.getByLabel("Type the version to switch").fill("pilot-courier-comp-v3"); await pay.getByLabel(/I want this/).check(); await pay.getByRole("button", { name: "Put in force" }).click();
  await expect(pay).toContainText("In force: pilot-courier-comp-v3");
  const goals = section(hq, "Targets");
  await goals.getByLabel(/^Monthly income/).fill("7000"); await goals.getByRole("button", { name: "Save targets" }).click(); await expect(flash(hq)).toContainText("Targets saved"); await expect(goals.getByLabel(/^Monthly income/)).toHaveValue("7000");
  const ai = section(hq, "AI budget this month");
  await ai.getByLabel(/^Limit/).fill("25"); await ai.getByRole("button", { name: "Save budget" }).click(); await expect(ai).toContainText("of $25.00");
  await hq.getByText(/^Show \d+ limits/).click();
  const lim = hq.locator("tr", { hasText: "signin account" });
  await lim.getByLabel("Requests for signin_account").fill("6"); await lim.getByLabel("Reason for signin_account").fill("tighter at launch"); await lim.getByRole("button", { name: "Save" }).click(); await expect(flash(hq)).toContainText("Limit changed");

  // and the next single order is held, as the screen said
  await merchant.goto("/app/merchant");
  const f = merchant.locator("form", { has: merchant.getByRole("button", { name: "Create & quote" }) });
  await f.getByLabel("Reference").fill("L-003"); await f.getByLabel("Pickup address").fill("1100 S Alamo St"); await f.getByLabel("Pickup ZIP").fill("78210");
  await f.getByLabel("Drop-off address").fill("6000 Broadway"); await f.getByLabel("Drop-off ZIP").fill("78209"); await f.getByLabel("Recipient", { exact: true }).fill("Rosa M"); await f.getByLabel("Recipient phone").fill("+1 210 555 0142");
  await f.getByRole("button", { name: "Create & quote" }).click(); await expect(flash(merchant)).toContainText("quoted but held");
});

test("a forgotten password: the emailed link survives a mail scanner, works once, and the old password stops working", async ({ browser }) => {
  const email = "forgetful@example.test", page = await person(browser, email), next = `${PW}-new`;
  await page.getByText("My account").click(); await page.getByRole("button", { name: "Sign out" }).click(); await page.waitForURL((u) => u.pathname === "/"); await page.goto("/signin");
  await page.getByRole("link", { name: "Forgot your password?" }).click();
  await page.getByLabel("Email").fill(email); await page.getByRole("button", { name: "Send reset link" }).click(); await expect(flash(page)).toContainText("a reset link is on its way");
  const link = await openMail(page, email, "recovery");
  await usable(page, "confirm-phone");
  await page.getByRole("button", { name: "Choose a new password" }).click(); await expect(page).toHaveURL(/\/auth\/password/);
  await page.getByLabel("New password").fill(next); await page.getByLabel("Confirm password").fill(next); await page.getByRole("button", { name: "Save password" }).click();
  await page.waitForURL(/\/app/);
  const again = await (await browser.newContext()).newPage();
  await again.goto(link); await again.getByRole("button", { name: "Choose a new password" }).click(); await expect(again.getByText("This link has expired. Request a new one.")).toBeVisible();
  const signIn = async (pw: string) => { await again.getByLabel("Email").fill(email); await again.getByLabel("Password").fill(pw); await again.getByRole("button", { name: "Sign in" }).click(); };
  await signIn(PW); await expect(again.getByText("Email or password is incorrect.")).toBeVisible();
  await signIn(next); await again.waitForURL(/\/app/);
  await again.goto("/auth/confirm?token_hash=short&type=signup"); await expect(again.getByText("This link is not valid.")).toBeVisible();
});

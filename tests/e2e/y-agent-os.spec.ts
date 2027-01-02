import { expect, test, type Page } from "@playwright/test";
import { closePool } from "@/server/db";
import { as, assignedOrder, readyOrder, U } from "./_orders";
import { largePng } from "./_photo";

test.describe.configure({ mode: "serial" });
test.afterAll(async () => { await closePool(); });

/** The AI from an empty installation to daily use, in the browser: nothing works before budget, switch and test; then each feature once; then one switch stops it all. */
const signIn = async (page: Page, who: string) => {
  await page.goto("/signin");
  await page.getByLabel("Email").fill(who);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\//);
};
const ok = (page: Page) => page.locator('[data-flash="ok"][role="status"]');
const flip = async (page: Page, to: "on" | "off", name: string) => {
  await page.goto("/app/settings");
  await page.getByLabel(`Reason for ${name}`, { exact: true }).fill("browser test");
  await page.getByRole("button", { name: `Turn ${to} ${name}`, exact: true }).click();
};

test("the AI is set up in order, helps in four places, and stops with one switch", async ({ browser }) => {
  test.setTimeout(120_000);
  const hq = await (await browser.newContext()).newPage(), shop = await (await browser.newContext()).newPage(), ops = await (await browser.newContext()).newPage();
  await signIn(hq, "hq@relaygrid.test"); await signIn(shop, "dispatch@alamo-florist.test"); await signIn(ops, "ops@relaygrid.test");

  // without AI: the ready-made questions answer from the records
  await hq.goto("/app/assistant");
  await expect(hq.getByLabel("Your question")).toHaveCount(0);
  await hq.getByRole("button", { name: "How many orders are open?" }).click();
  await expect(hq.getByText("From the records")).toBeVisible();
  await shop.goto("/app/merchant/intake");
  await expect(shop.getByText("This is switched off.")).toBeVisible();

  // set-up, in the order the page gives
  await flip(hq, "on", "AI model");
  await expect(hq.getByText("set this month's AI budget first")).toBeVisible();
  await hq.goto("/app/agents");
  await hq.getByLabel("Budget in $").fill("40"); await hq.getByRole("button", { name: "Save budget" }).click();
  await expect(ok(hq)).toContainText("$40");
  await flip(hq, "on", "AI model"); await expect(ok(hq)).toBeVisible();
  await flip(hq, "on", "AI answers in the assistant"); await expect(hq.getByText("run the answer test first")).toBeVisible();
  await hq.goto("/app/agents");
  await hq.getByRole("button", { name: "Run the test" }).click();
  await expect(ok(hq)).toContainText("10 of 10 right");
  for (const n of ["AI answers in the assistant", "Orders from an email, PDF or photo", "AI drafts"]) { await flip(hq, "on", n); await expect(ok(hq)).toBeVisible(); }

  // a shop pastes an email and gets a form to check; what the email lacks stays empty
  await shop.goto("/app/merchant");
  await shop.getByRole("link", { name: "Fill in from an email, PDF or photo" }).click(); await shop.waitForURL(/merchant\/intake/);
  await shop.getByLabel("Message", { exact: true }).fill("Hello, please bring 2 boxes to Dana Example, 200 E Houston St, San Antonio 78205, phone 210-555-0142. Ref MAIL-1.");
  await shop.getByRole("button", { name: "Read orders" }).click();
  await expect(shop.getByLabel("Recipient phone")).toHaveValue("210-555-0142");
  await expect(shop.getByLabel("Packages")).toHaveValue("2");
  await shop.getByLabel("Pickup address").fill("100 Main Plaza, San Antonio"); await shop.getByLabel("Pickup ZIP").fill("78205");
  await shop.getByRole("button", { name: "Create & quote" }).click();
  await expect(ok(shop)).toContainText(/Order [0-9a-f]{8} (quoted|saved as draft)/);
  await expect(shop.getByText("MAIL-1").first()).toBeVisible();

  // a file works too, and a form can be thrown away
  await shop.goto("/app/merchant/intake");
  await shop.getByLabel(/Or a file/).setInputFiles({ name: "order.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 test") });
  await shop.getByRole("button", { name: "Read orders" }).click();
  await expect(shop.getByLabel("Recipient", { exact: true })).toHaveValue("File Example");
  await shop.getByRole("button", { name: "Remove" }).click();
  await expect(shop.getByText("Check order")).toHaveCount(0);

  // support: a draft to check, changed by a person, then sent
  await shop.goto("/app/merchant");
  await shop.getByLabel("Message", { exact: true }).fill("My parcel is late, where is it now?");
  await shop.getByRole("button", { name: "Ask support" }).click(); await expect(ok(shop)).toBeVisible();
  await ops.goto("/app/ops");
  await ops.getByRole("button", { name: /^Draft a reply to: My parcel is late/ }).click();
  const draft = ops.getByLabel("Reply, drafted by AI: check it before you send it");
  await expect(draft).toHaveValue(/looking into it/);
  await draft.fill("Hi, the courier is two streets away and arrives in ten minutes.");
  await ops.getByRole("button", { name: "Send reply" }).first().click(); await expect(ok(ops)).toContainText("Reply recorded");

  // head office: a free question, the day's summary, the cost
  await hq.goto("/app/assistant");
  await hq.getByLabel("Your question").fill("Which orders are late right now?"); await hq.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(hq.getByText("Written by AI, check it")).toBeVisible();
  await expect(hq.getByText("Looked at: Orders that are late")).toBeVisible();
  await hq.goto("/app/hq"); await hq.getByRole("button", { name: "Write a summary" }).click();
  await expect(hq.getByText("The day so far in short.")).toBeVisible();
  await hq.goto("/app/agents");
  await expect(hq.getByRole("region", { name: "Table: AI requests by feature" })).toContainText("Orders from messages");

  // one switch, and it is all off
  await flip(hq, "off", "AI model"); await expect(ok(hq)).toBeVisible();
  await hq.goto("/app/assistant");
  await hq.getByLabel("Your question").fill("Which orders are late right now?"); await hq.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(hq.getByText("The AI model is switched off.")).toBeVisible();
  await hq.getByRole("button", { name: "Delete this conversation" }).click(); await expect(hq.getByText("Written by AI, check it")).toHaveCount(0);
  for (const n of ["AI answers in the assistant", "Orders from an email, PDF or photo", "AI drafts"]) { await flip(hq, "off", n); await expect(ok(hq)).toBeVisible(); }
  for (const p of [hq, shop, ops]) await p.context().close();
});

test("a suggestion and a photo flag wait for operations, who decide", async ({ browser }) => {
  test.setTimeout(120_000);
  const order = await assignedOrder("AI-PHOTO", U.courier, 5);                       // later than the routes other files leave with this courier
  await as(U.courier)((q) => q("select public.transition_order($1, 'arrived_pickup')", [order]));
  await readyOrder("AI-PLAN");
  const hq = await (await browser.newContext()).newPage(), ops = await (await browser.newContext()).newPage(), eve = await (await browser.newContext()).newPage();
  await signIn(hq, "hq@relaygrid.test"); await signIn(ops, "ops@relaygrid.test"); await signIn(eve, "eve@couriers.test");
  for (const n of ["AI model", "AI answers in the assistant", "AI photo check"]) { await flip(hq, "on", n); await expect(ok(hq)).toBeVisible(); }

  // the assistant suggests; nothing happens until a person in operations says so
  await ops.goto("/app/assistant");
  await ops.getByLabel("Your question").fill("What should we plan next?"); await ops.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(ops.getByText("Written by AI, check it")).toBeVisible();
  await ops.goto("/app/agents");
  await expect(ops.getByText("Orders wait and couriers are free.")).toBeVisible();
  await ops.getByRole("button", { name: /^Do it: Plan the waiting orders/ }).click();
  await expect(ok(ops)).toContainText(/Planned \d+ route/);
  await expect(ops.getByRole("button", { name: /^Do it: Plan the waiting orders/ })).toHaveCount(0);

  // the courier is not held up by the check; the flag goes to operations
  await eve.goto("/app/courier");
  const pickup = eve.locator("form", { has: eve.getByRole("button", { name: "Save pickup photo" }) }).first();
  await pickup.getByLabel("Pickup photo").setInputFiles({ name: "counter.png", mimeType: "image/png", buffer: largePng(40, 30) });
  await pickup.getByRole("button", { name: "Save pickup photo" }).click();
  await expect(ok(eve)).toContainText("pickup photo recorded");
  await expect(async () => { await ops.goto("/app/agents"); await expect(ops.getByText("Unclear photo: order AI-PHOTO")).toBeVisible({ timeout: 1_000 }); }).toPass({ timeout: 15_000 });
  await ops.getByRole("listitem").filter({ hasText: "order AI-PHOTO" }).getByRole("button", { name: "It is fine" }).click(); await expect(ok(ops)).toBeVisible();
  await expect(ops.getByText("Unclear photo: order AI-PHOTO")).toHaveCount(0);

  // operations can stop all AI alone
  await ops.goto("/app/agents"); await ops.getByRole("button", { name: "Stop all AI" }).click();
  await expect(ok(ops)).toContainText("All AI is stopped"); await expect(ops.getByText("AI is off: fixed rules")).toBeVisible();
  for (const n of ["AI answers in the assistant", "AI photo check"]) { await flip(hq, "off", n); await expect(ok(hq)).toBeVisible(); }
  for (const p of [hq, ops, eve]) await p.context().close();
});

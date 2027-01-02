import { test, expect, type Page } from "@playwright/test";
import { createHmac } from "node:crypto";

/**
 * B58/B70: persona controls that were added for database commands which had no surface. Each one is driven through
 * the real UI (or, for the provider callback, the real webhook route) and its persistent result is read back from a
 * page, never inserted by the test. Runs after pilot.spec.ts (alphabetical, one worker), which leaves order E2E-001
 * delivered by eve and settled. Synthetic data only.
 */
test.describe.configure({ mode: "serial" });

async function signIn(page: Page, email: string) {
  await page.context().clearCookies({ name: /^rg_(?!view$)/ });
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\//);
}
const flash = (page: Page) => page.locator('[data-flash="ok"][role="status"]');
const alert = (page: Page) => page.locator('[data-flash="error"][role="alert"]');
const ALAMO = "10000000-0000-0000-0000-00000000000a";

test("merchant invites a user; the invitee redeems the code and gains the workspace; a second invite is revoked", async ({ page }) => {
  await signIn(page, "owner@alamo-florist.test");
  await page.goto(`/app/merchant?org=${ALAMO}`);
  const team = page.locator("section", { has: page.getByRole("heading", { name: "Team", exact: true }) });
  await team.getByRole("textbox", { name: "Email" }).fill("owner@pearl-bakery.test");
  await team.getByRole("combobox", { name: "Role", exact: true }).selectOption("viewer");
  await team.getByRole("button", { name: "Invite" }).click();
  await expect(flash(page)).toContainText("Invitation created");
  const code = /\/join\/([0-9a-f]{64})/.exec((await flash(page).textContent()) ?? "")![1]!;
  await expect(page.locator("tr", { hasText: "owner@pearl-bakery.test" })).toContainText("pending");

  // a second invitation, revoked before use
  await team.getByRole("textbox", { name: "Email" }).fill("nobody@example.test");
  await team.getByRole("button", { name: "Invite" }).click();
  await expect(flash(page)).toContainText("Invitation created");
  await page.locator("tr", { hasText: "nobody@example.test" }).getByRole("button", { name: "Revoke" }).click();
  await expect(flash(page)).toContainText("Invitation revoked");
  await expect(page.locator("tr", { hasText: "nobody@example.test" })).toContainText("revoked");

  // the wrong account cannot redeem it
  await signIn(page, "customer@example.test");
  await page.goto("/app/disabled");
  await page.getByLabel("Invitation code").fill(code);
  await page.getByRole("button", { name: "Join organization" }).click();
  await expect(alert(page)).toBeVisible();

  // the invited account can, once
  await signIn(page, "owner@pearl-bakery.test");
  await page.goto("/app/disabled");
  await page.getByLabel("Invitation code").fill(code);
  await page.getByRole("button", { name: "Join organization" }).click();
  await page.waitForURL(/\/app\/merchant/);
  await page.goto(`/app/merchant?org=${ALAMO}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Alamo Florist");
  await expect(page.getByRole("button", { name: "Create & quote" })).toHaveCount(0);   // viewer: read-only
  await page.goto("/app/disabled");
  await page.getByLabel("Invitation code").fill(code);
  await page.getByRole("button", { name: "Join organization" }).click();
  await expect(alert(page)).toBeVisible();                                              // single use

  await signIn(page, "owner@alamo-florist.test");
  await page.goto(`/app/merchant?org=${ALAMO}`);
  const rows = page.locator("tr", { hasText: "owner@pearl-bakery.test" });
  const saveRole = page.getByRole("button", { name: "Save role" });
  await expect(rows.filter({ hasNot: saveRole })).toContainText("accepted");                  // invitation
  await expect(rows.filter({ has: saveRole }).getByRole("combobox")).toHaveValue("viewer");  // B72: now a member, with the invited role
});

test("merchant defines a recurring schedule and pauses it", async ({ page }) => {
  await signIn(page, "owner@alamo-florist.test");
  await page.goto(`/app/merchant?org=${ALAMO}`);
  await page.getByText("New recurring schedule").click();
  const f = page.locator("form", { has: page.getByRole("button", { name: "Save schedule" }) });
  await f.getByLabel("Name").fill("E2E weekday bouquets");
  await f.getByLabel("Starts on").fill(new Date().toISOString().slice(0, 10));
  await f.getByLabel("Pickup address").fill("1100 S Alamo St, San Antonio, TX");
  await f.getByLabel("Pickup ZIP").fill("78210");
  await f.getByLabel("Lat").nth(0).fill("29.4106"); await f.getByLabel("Lng").nth(0).fill("-98.4936");
  await f.getByLabel("Drop-off address").fill("6000 Broadway, San Antonio, TX");
  await f.getByLabel("Drop-off ZIP").fill("78209");
  await f.getByLabel("Lat").nth(1).fill("29.476"); await f.getByLabel("Lng").nth(1).fill("-98.4651");
  await f.getByLabel("Recipient", { exact: true }).fill("Front desk");
  await f.getByLabel("Recipient phone").fill("+1 210 555 0199");
  await f.getByRole("button", { name: "Save schedule" }).click();
  await expect(flash(page)).toContainText("Recurring schedule");
  const row = page.locator("tr", { hasText: "E2E weekday bouquets" });
  await expect(row).toContainText("Mon Tue Wed Thu Fri");
  await expect(row).toContainText("active");
  await row.getByLabel("Pause reason").fill("holiday closure");
  await row.getByRole("button", { name: "Pause" }).click();
  await expect(page.locator("tr", { hasText: "E2E weekday bouquets" })).toContainText("active");   // a start date is required
  await row.getByLabel("Pause from").fill("2026-12-24"); await row.getByLabel("Pause until").fill("2026-12-26");
  await row.getByRole("button", { name: "Pause" }).click();
  await expect(flash(page)).toContainText("Schedule paused");
  await expect(page.locator("tr", { hasText: "E2E weekday bouquets" })).toContainText("paused 2026-12-24 → 2026-12-26");
  await page.locator("tr", { hasText: "E2E weekday bouquets" }).getByRole("button", { name: "Resume" }).click();
  await expect(flash(page)).toContainText("Schedule resumed");
  await expect(page.locator("tr", { hasText: "E2E weekday bouquets" })).toContainText("active");
});

test("customer cancels before pickup and saves notification preferences", async ({ page }) => {
  await signIn(page, "customer@example.test");
  await page.goto("/app/customer");
  const f = page.locator("form", { has: page.getByRole("button", { name: "Request quote" }) });
  await f.getByLabel("Pickup address").fill("1100 S Alamo St, San Antonio, TX");
  await f.getByLabel("Pickup ZIP").fill("78210");
  await f.getByLabel("Lat").nth(0).fill("29.4106"); await f.getByLabel("Lng").nth(0).fill("-98.4936");
  await f.getByLabel("Drop-off address").fill("6000 Broadway, San Antonio, TX");
  await f.getByLabel("Drop-off ZIP").fill("78209");
  await f.getByLabel("Lat").nth(1).fill("29.476"); await f.getByLabel("Lng").nth(1).fill("-98.4651");
  await f.getByLabel("Recipient", { exact: true }).fill("Sam");
  await f.getByLabel("Recipient phone").fill("+1 210 555 0101");
  await f.getByRole("button", { name: "Request quote" }).click();
  await expect(flash(page)).toContainText("Quoted");
  const quoted = page.locator("tr", { hasText: "quoted" }).first();
  await quoted.getByRole("button", { name: "Cancel" }).click();
  await expect(flash(page)).toContainText("Delivery cancelled");
  await expect(page.locator("tr").filter({ hasText: "cancelled" }).first()).toBeVisible();

  await page.getByLabel("Text messages (SMS)").check();
  await page.getByLabel("Quiet from").fill("21:00");
  await page.getByLabel("Quiet until").fill("07:00");
  await page.getByRole("button", { name: "Save preferences" }).click();
  await expect(flash(page)).toContainText("preferences saved");
  await page.reload();
  await expect(page.getByLabel("Text messages (SMS)")).toBeChecked();
  await expect(page.getByLabel("Quiet from")).toHaveValue("21:00");
});

test("payout chain: settlement holds eve's payout → eve consents to (simulated) screening → finance releases and approves", async ({ page }) => {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  await signIn(page, "finance@relaygrid.test");
  await page.goto("/app/finance");
  const batch = page.locator("form", { has: page.getByRole("button", { name: "Run batch" }) });
  await batch.getByLabel("Period start").fill(today); await batch.getByLabel("Period end").fill(today);
  await batch.getByRole("button", { name: "Run batch" }).click();
  await expect(flash(page)).toContainText("Settlement batch");
  const payout = page.locator("tr", { hasText: "eve" }).filter({ has: page.getByRole("button", { name: "Release hold" }) });
  await expect(payout).toBeVisible();
  await payout.getByRole("button", { name: "Release hold" }).click();
  await expect(alert(page)).toContainText("screening");                                  // not yet: no valid screening

  await signIn(page, "eve@couriers.test");
  await page.goto("/app/courier");
  await expect(page.locator("tr", { hasText: /held/i }).first()).toBeVisible();          // the courier sees the hold
  await page.getByLabel(/I consent to a background screening/).check();
  await page.getByRole("button", { name: "Request screening" }).click();
  await expect(flash(page)).toContainText("SIMULATED_CLEAR");
  await expect(flash(page)).toContainText("not a real background check");

  await signIn(page, "finance@relaygrid.test");
  await page.goto("/app/finance");
  await page.locator("tr", { hasText: "eve" }).getByRole("button", { name: "Release hold" }).first().click();
  await expect(flash(page)).toContainText("Hold released");
  await page.locator("tr", { hasText: "eve" }).getByRole("button", { name: "Approve" }).first().click();
  await expect(flash(page)).toContainText("Payout approved");

  await signIn(page, "eve@couriers.test");
  await page.goto("/app/courier");
  await expect(page.locator("tr", { hasText: /approved/i }).first()).toBeVisible();
});

test("merchant disputes the settled delivery; finance refunds part of it and the order closes", async ({ page }) => {
  await signIn(page, "dispatch@alamo-florist.test");
  const row = page.locator("tr", { hasText: "E2E-001" });
  await row.getByLabel("Dispute reason").fill("bouquet arrived damaged");
  await row.getByRole("button", { name: "Dispute" }).click();
  await expect(flash(page)).toContainText("disputed");

  await signIn(page, "finance@relaygrid.test");
  await page.goto("/app/finance");
  const d = page.locator("tr", { hasText: "E2E-001" }).filter({ has: page.getByLabel("Dispute rationale") });
  await d.getByLabel("Outcome").selectOption("refund");
  await d.getByLabel("Refund amount").fill("1.00");
  await d.getByLabel("Dispute rationale").fill("photo shows damage; partial credit agreed");
  await d.getByRole("button", { name: "Resolve" }).click();
  await expect(flash(page)).toContainText("refund");
  await expect(page.getByText("balanced", { exact: true })).toBeVisible();

  await signIn(page, "dispatch@alamo-florist.test");
  await expect(page.locator("tr", { hasText: "E2E-001" })).toContainText("closed");
});

test("an unmatched provider callback lands in the finance review queue and is resolved with a note", async ({ page, request }) => {
  const secret = process.env.PAYMENTS_WEBHOOK_SECRET!;
  const body = JSON.stringify({ id: `evt_e2e_${Date.now()}`, type: "payment.captured", intent_id: "00000000-0000-4000-8000-00000000e2e0", to: "CAPTURED", amount_cents: 1234 });
  const t = Math.floor(Date.now() / 1000);
  const res = await request.post("/api/webhooks/payments", { data: body, headers: { "content-type": "application/json",
    "x-relaygrid-signature": `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}` } });
  expect(res.status()).toBe(202);
  expect((await res.json()).status).not.toBe("applied");

  await signIn(page, "finance@relaygrid.test");
  await page.goto("/app/finance");
  const ev = page.locator("tr", { hasText: "payment.captured" }).first();
  await expect(ev).toBeVisible();
  await ev.getByLabel("Resolution note").fill("no such intent at the simulated provider; test event");
  await ev.getByRole("button", { name: "Resolve" }).click();
  await expect(flash(page)).toContainText("marked resolved");
  await expect(page.locator("tr", { hasText: "payment.captured" })).toHaveCount(0);
});

test("operations cancels an unassigned route and closes the operating day", async ({ page }) => {
  await signIn(page, "dispatch@alamo-florist.test");
  const f = page.locator("form", { has: page.getByRole("button", { name: "Create & quote" }) });
  await f.getByLabel("Reference").fill("E2E-ROUTE-CANCEL");
  await f.getByLabel("Pickup address").fill("1100 S Alamo St, San Antonio, TX");
  await f.getByLabel("Pickup ZIP").fill("78210");
  await f.getByLabel("Lat").nth(0).fill("29.4106"); await f.getByLabel("Lng").nth(0).fill("-98.4936");
  await f.getByLabel("Drop-off address").fill("6000 Broadway, San Antonio, TX");
  await f.getByLabel("Drop-off ZIP").fill("78209");
  await f.getByLabel("Lat").nth(1).fill("29.476"); await f.getByLabel("Lng").nth(1).fill("-98.4651");
  await f.getByLabel("Recipient", { exact: true }).fill("Lee");
  await f.getByLabel("Recipient phone").fill("+1 210 555 0177");
  await f.getByRole("button", { name: "Create & quote" }).click();
  await page.locator("tr", { hasText: "E2E-ROUTE-CANCEL" }).getByRole("button", { name: "Confirm" }).click();
  await page.locator("tr", { hasText: "E2E-ROUTE-CANCEL" }).getByRole("button", { name: "Mark ready" }).click();
  await expect(flash(page)).toContainText("ready for pickup");

  await signIn(page, "ops@relaygrid.test");
  await page.goto("/app/ops");
  await page.getByRole("button", { name: "Plan routes" }).click();
  await expect(flash(page)).toContainText("Planned 1 route(s)");
  const planned = page.locator("tr", { hasText: "planned" }).filter({ has: page.getByLabel("Cancel reason") }).first();
  await planned.getByLabel("Cancel reason").fill("merchant asked to hold");
  await planned.getByRole("button", { name: "Cancel" }).click();
  await expect(flash(page)).toContainText("Route cancelled");
  await expect(page.getByRole("button", { name: "Plan routes" }).first()).toBeEnabled();  // the order is ready again

  await page.getByRole("button", { name: "Close day" }).click();
  await expect(flash(page)).toContainText(/Day \d{4}-\d{2}-\d{2} closed/);
  await expect(page.getByRole("button", { name: "Close day" })).toBeDisabled();
});

test("B79: HQ reviews an agent recommendation, records its outcome, and runs the evaluator", async ({ page }) => {
  await signIn(page, "hq@relaygrid.test");
  await page.goto("/app/agents");
  await page.locator("tr", { hasText: "Business intelligence" }).getByRole("button", { name: "Run" }).click();
  await expect(flash(page)).toContainText(/SAGE: (proposed|escalated)/);
  const history = page.getByRole("region", { name: /Table: When, Agent, Trigger/ });
  const row = history.getByRole("row").filter({ hasText: "SAGE" }).filter({ has: page.getByRole("button", { name: "Accept" }) }).first();
  await row.getByRole("button", { name: "Accept" }).click();
  await expect(flash(page)).toContainText("Review recorded");
  const reviewed = history.getByRole("row").filter({ hasText: "SAGE" }).filter({ has: page.getByRole("button", { name: "Record outcome" }) }).first();
  await reviewed.getByLabel("Authorized action").fill("briefing_read");
  await reviewed.getByLabel("Human feedback").fill("briefing matched the day");
  await reviewed.getByLabel("Rating").selectOption("1");
  await reviewed.getByRole("button", { name: "Record outcome" }).click();
  await expect(flash(page)).toContainText("Outcome recorded");
  const perf = page.getByRole("region", { name: "Table: Agent performance" });
  await expect(perf.getByRole("row").filter({ hasText: "SAGE" }).first()).toBeVisible();
  await page.getByRole("button", { name: "Evaluate now" }).click();
  await expect(flash(page)).toContainText(/Evaluated 8 agents: \d+ new proposal/);
});

test("B80: finance issues a merchant invoice, opens its document, the merchant sees it, and finance reconciles with the provider", async ({ page }) => {
  await signIn(page, "finance@relaygrid.test");
  await page.goto("/app/finance");
  const card = page.locator("section", { has: page.getByRole("heading", { name: "Merchant invoices" }) });
  await card.getByLabel("Merchant").selectOption({ label: "Alamo Florist" });
  await card.getByRole("button", { name: "Issue invoice" }).click();
  await expect(flash(page)).toContainText(/Invoice INV-\d{6}-[0-9A-F]{6}-\d{4} issued for \$\d+\.\d{2}/);
  const number = (await flash(page).textContent())!.match(/INV-\d{6}-[0-9A-F]{6}-\d{4}/)![0];
  const aging = page.getByRole("region", { name: "Table: Receivables aging" });
  await expect(aging.locator("tr", { hasText: number })).toContainText("current");
  const href = await aging.getByRole("link", { name: number }).getAttribute("href");
  const doc = await page.request.get(href!);
  expect(doc.status()).toBe(200);
  expect(await doc.text()).toMatch(new RegExp(`Invoice ${number}[\\s\\S]*SIMULATED[\\s\\S]*Alamo Florist`));

  const recon = page.locator("section", { has: page.getByRole("heading", { name: "Provider reconciliation" }) });
  await recon.getByRole("button", { name: "Reconcile with provider" }).click();
  await expect(flash(page)).toContainText(/Provider reconciliation: \d+ pulled, \d+ matched, \d+ in flight, \d+ finding\(s\)\./);
  await expect(page.getByRole("region", { name: "Table: Provider reconciliation runs" }).locator("tr", { hasText: "manual" }).first()).toBeVisible();

  await signIn(page, "owner@alamo-florist.test");
  await page.goto(`/app/merchant?org=${ALAMO}`);
  await expect(page.getByRole("region", { name: "Table: Invoices" }).getByRole("link", { name: number })).toBeVisible();
  expect((await page.request.get(href!)).status()).toBe(200);
  await signIn(page, "owner@pearl-bakery.test");
  expect((await page.request.get(href!)).status()).toBe(404);                                   // another merchant: not found
});

test("B82: customer asks support; operations replies; the customer reads the reply and closes; merchant pauses and resumes the contract; CRM shows the lifecycle", async ({ page }) => {
  await signIn(page, "customer@example.test");
  await page.goto("/app/customer");
  const help = page.locator("section", { has: page.getByRole("heading", { name: "Help with a delivery" }) });
  await help.getByLabel("Topic").selectOption("change_request");
  await help.getByLabel("Message").fill("E2E-SUPPORT please leave it with the front desk");
  await help.getByRole("button", { name: "Ask support" }).click();
  await expect(flash(page)).toContainText("Request sent");
  const mine = page.getByRole("region", { name: "Table: My support requests" });
  await expect(mine.getByRole("row").filter({ hasText: "change request" }).first()).toContainText("open");

  await signIn(page, "ops@relaygrid.test");
  await page.goto("/app/ops");
  const queue = page.getByRole("region", { name: "Table: Support requests" });
  const ask = queue.getByRole("row").filter({ hasText: "E2E-SUPPORT" });
  await ask.getByLabel("Reply").fill("Noted: the courier will leave it at the front desk.");
  await ask.getByRole("button", { name: "Send reply" }).click();
  await expect(flash(page)).toContainText("Reply recorded");

  await signIn(page, "customer@example.test");
  await page.goto("/app/customer");
  const answered = page.getByRole("region", { name: "Table: My support requests" }).getByRole("row").filter({ hasText: "front desk" });
  await expect(answered).toContainText("answered");
  await answered.getByRole("button", { name: "Close" }).click();
  await expect(flash(page)).toContainText("Request closed");
  await expect(page.getByRole("region", { name: "Table: My support requests" }).getByRole("row").filter({ hasText: "front desk" })).toContainText("closed");

  await signIn(page, "owner@alamo-florist.test");
  await page.goto(`/app/merchant?org=${ALAMO}`);
  const pause = page.locator("section", { has: page.getByRole("heading", { name: "Contract pause" }) });
  const day = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  await pause.getByLabel("Pause from").fill(day);
  await pause.getByLabel("Reason").fill("E2E contract renegotiation");
  await pause.getByRole("button", { name: "Pause contract" }).click();
  await expect(flash(page)).toContainText("Contract paused");
  const row = page.getByRole("region", { name: "Table: Contract pauses" }).getByRole("row").filter({ hasText: "E2E contract renegotiation" });
  await expect(row).toContainText("paused");
  await row.getByRole("button", { name: "End pause" }).click();
  await expect(flash(page)).toContainText("Contract pause ended");
  await expect(page.getByRole("region", { name: "Table: Contract pauses" }).getByRole("row").filter({ hasText: "E2E contract renegotiation" })).toContainText("ended");

  await signIn(page, "hq@relaygrid.test");
  await page.goto("/app/crm");
  await expect(page.getByRole("heading", { name: "Merchant lifecycle" })).toBeVisible();
  // the E2E seed holds no converted merchant: the card shows its empty state (never invented rows); with one, its row
  const card = page.locator("section", { has: page.getByRole("heading", { name: "Merchant lifecycle" }) });
  await expect(card.getByRole("region", { name: /Table: Merchant lifecycle/ }).or(card.getByText("No converted merchants yet."))).toBeVisible();
  await expect(card.getByText("Record evidence for a legacy merchant")).toBeVisible();
});

test("B83: the founder declares an absence with no backup staffed; new intake pauses for the merchant; the founder restores", async ({ page }) => {
  await signIn(page, "hq@relaygrid.test");
  await page.goto("/app/hq");
  const card = page.locator("section", { has: page.getByRole("heading", { name: "Business continuity" }) });
  await expect(card).toContainText("not staffed");
  await card.getByLabel("Absent for (hours)").fill("4");
  await card.getByLabel("Absence reason").fill("E2E unplanned absence");
  await card.getByRole("button", { name: "Declare unavailable" }).click();
  await expect(flash(page)).toContainText("No backup operator is staffed");
  await expect(card).toContainText("paused");

  await signIn(page, "dispatch@alamo-florist.test");
  await page.goto(`/app/merchant?org=${ALAMO}`);
  const f = page.locator("form", { has: page.getByRole("button", { name: "Create & quote" }) });
  await f.getByLabel("Reference").fill("E2E-INTAKE-PAUSED");
  await f.getByLabel("Pickup address").fill("1100 S Alamo St, San Antonio, TX");
  await f.getByLabel("Pickup ZIP").fill("78210");
  await f.getByLabel("Lat").nth(0).fill("29.4106"); await f.getByLabel("Lng").nth(0).fill("-98.4936");
  await f.getByLabel("Drop-off address").fill("6000 Broadway, San Antonio, TX");
  await f.getByLabel("Drop-off ZIP").fill("78209");
  await f.getByLabel("Lat").nth(1).fill("29.476"); await f.getByLabel("Lng").nth(1).fill("-98.4651");
  await f.getByLabel("Recipient", { exact: true }).fill("Lee");
  await f.getByLabel("Recipient phone").fill("+1 210 555 0177");
  await f.getByRole("button", { name: "Create & quote" }).click();
  await expect(alert(page)).toContainText("paused");

  await signIn(page, "hq@relaygrid.test");
  await page.goto("/app/hq");
  await card.getByLabel("Restoration note").fill("E2E founder back");
  await card.getByRole("button", { name: "Restore operations" }).click();
  await expect(flash(page)).toContainText("Operations restored");
  await expect(card).toContainText("open");
  await expect(card.getByRole("button", { name: "Declare unavailable" })).toBeVisible();
});

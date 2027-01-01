import { test, type Page } from "@playwright/test";

// Temporary: where does a repeated sign-in stall in Firefox? Removed once answered.
test("diag: repeated sign-in in one tab", async ({ page }) => {
  test.setTimeout(240_000);
  let log: string[] = []; const t0 = Date.now(); const at = () => String(Date.now() - t0).padStart(6);
  page.on("request", (r) => { if (!r.url().includes("/_next/static/media")) log.push(`${at()} > ${r.method()} ${r.resourceType()} ${r.url().slice(21, 120)}`); });
  page.on("response", (r) => { if (!r.url().includes("/_next/static")) log.push(`${at()} < ${r.status()} ${r.url().slice(21, 120)} ${r.headers()["x-action-redirect"] ?? r.headers()["location"] ?? ""}`); });
  page.on("requestfailed", (r) => log.push(`${at()} ! ${r.url().slice(21, 120)} ${r.failure()?.errorText}`));
  page.on("console", (m) => log.push(`${at()} console ${m.type()} ${m.text().slice(0, 300)}`));
  page.on("pageerror", (e) => log.push(`${at()} pageerror ${String(e).slice(0, 300)}`));
  page.on("framenavigated", (f) => log.push(`${at()} nav ${f.url()}`));
  let n = 0, stalls = 0;
  const signIn = async (p: Page, email: string) => {
    n++; log = [];
    await p.context().clearCookies();
    await p.goto("/signin");
    await p.getByLabel("Email").fill(email);
    log.push(`${at()} click`);
    await p.getByRole("button", { name: "Continue" }).click();
    log.push(`${at()} clicked`);
    try { await p.waitForURL(/\/app\/[a-z]/, { timeout: 8000 }); await p.waitForLoadState("networkidle"); }
    catch {
      stalls++;
      const s = await Promise.race([p.evaluate(() => ({ url: location.href, ready: document.readyState, text: document.body.innerText.slice(0, 300), email: document.querySelector<HTMLInputElement>("input[name=email]")?.value,
        form: document.querySelector("form")?.outerHTML.slice(0, 500), sw: navigator.serviceWorker?.controller?.scriptURL ?? null })), new Promise((r) => setTimeout(() => r("page does not answer"), 3000))]);
      if (stalls <= 3) console.log(`STALL #${n} ${email}\n${log.join("\n")}\n${JSON.stringify(s, null, 1)}`);
    }
  };
  while (Date.now() - t0 < 150_000) {
    await signIn(page, "dispatch@alamo-florist.test");
    for (const f of ["/app/hq", "/app/finance", "/app/ops", "/app/health", "/app/economics", "/app/courier"]) await page.goto(f);
    await signIn(page, "operator@territory-partner.test"); await page.goto("/app/merchant");
    await signIn(page, "finance@relaygrid.test"); await page.goto("/app/finance");
  }
  console.log(`DIAG sign-ins ${n}, stalls ${stalls}`);
});

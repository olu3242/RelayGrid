import { test, type Page } from "@playwright/test";

// Temporary: where does a repeated sign-in stall in Firefox? Removed once answered.
const V = process.env.DIAG_VARIANT;
if (V === "prefs") test.use({ launchOptions: { firefoxUserPrefs: { "dom.input_events.security.minNumTicks": 0, "dom.input_events.security.minTimeElapsedInMS": 0 } } });
test("diag: repeated sign-in in one tab", async ({ page }) => {
  test.setTimeout(240_000);
  let log: string[] = []; const t0 = Date.now(); const at = () => String(Date.now() - t0).padStart(6);
  page.on("request", (r) => { if (!r.url().includes("/_next/static/media")) log.push(`${at()} > ${r.method()} ${r.resourceType()} ${r.url().slice(21, 120)}`); });
  page.on("response", (r) => { if (!r.url().includes("/_next/static")) log.push(`${at()} < ${r.status()} ${r.url().slice(21, 120)} ${r.headers()["x-action-redirect"] ?? r.headers()["location"] ?? ""}`); });
  page.on("requestfailed", (r) => log.push(`${at()} ! ${r.url().slice(21, 120)} ${r.failure()?.errorText}`));
  page.on("console", (m) => log.push(`${at()} console ${m.type()} ${m.text().slice(0, 300)}`));
  page.on("pageerror", (e) => log.push(`${at()} pageerror ${String(e).slice(0, 300)}`));
  page.on("framenavigated", (f) => log.push(`${at()} nav ${f.url()}`));
  await page.addInitScript(() => {
    const w = window as unknown as { __ev: string[] }; w.__ev = [];
    const d = (e: EventTarget | null) => e instanceof Element ? `${e.tagName}${e.textContent ? ":" + e.textContent.slice(0, 12) : ""}` : String(e);
    for (const t of ["mousedown", "mouseup", "click", "submit", "invalid"]) for (const c of [true, false])
      window.addEventListener(t, (e) => { const m = e as MouseEvent; w.__ev.push(`${Math.round(performance.now())} ${t} ${c ? "capture" : "bubble"} ${d(e.target)} ${m.clientX ?? ""},${m.clientY ?? ""} prevented=${e.defaultPrevented} btn=${JSON.stringify(document.querySelector("form button")?.getBoundingClientRect().toJSON() ?? null)}`); }, c);
    const f = window.fetch; window.fetch = (...a) => { w.__ev.push(`${Math.round(performance.now())} fetch ${String(a[0]).slice(0, 80)} ${a[1]?.method ?? "GET"}`); return f(...a); };
    document.addEventListener("DOMContentLoaded", () => w.__ev.push(`${Math.round(performance.now())} DOMContentLoaded`)); window.addEventListener("load", () => w.__ev.push(`${Math.round(performance.now())} load`));
    document.fonts?.addEventListener("loadingdone", () => w.__ev.push(`${Math.round(performance.now())} fonts loaded`));
  });
  let n = 0, stalls = 0;
  const signIn = async (p: Page, email: string) => {
    n++; log = [];
    await p.context().clearCookies();
    await p.goto("/signin");
    await p.getByLabel("Email").fill(email);
    if (V === "settle") await p.evaluate(() => new Promise<void>((r) => { let n = 0; const f = () => (++n > 10 && performance.now() > 300 ? r() : requestAnimationFrame(f)); f(); }));
    log.push(`${at()} click`);
    await p.getByRole("button", { name: "Continue" }).click();
    log.push(`${at()} clicked`);
    try { await p.waitForURL(/\/app\/[a-z]/, { timeout: 8000 }); await p.waitForLoadState("networkidle"); }
    catch {
      stalls++;
      const s = await Promise.race([p.evaluate(() => ({ url: location.href, ready: document.readyState, text: document.body.innerText.slice(0, 300), email: document.querySelector<HTMLInputElement>("input[name=email]")?.value,
        form: document.querySelector("form")?.outerHTML.slice(0, 300), ev: (window as unknown as { __ev: string[] }).__ev, sw: navigator.serviceWorker?.controller?.scriptURL ?? null })), new Promise((r) => setTimeout(() => r("page does not answer"), 3000))]);
      if (stalls <= 3) console.log(`STALL #${n} ${email}\n${log.join("\n")}\n${JSON.stringify(s, null, 1)}`);
      await p.getByRole("button", { name: "Continue" }).click({ timeout: 3000 }).catch(() => {});
      console.log(`SECOND CLICK ${await p.waitForURL(/\/app\/[a-z]/, { timeout: 8000 }).then(() => "works", () => "stalls too")}`);
    }
  };
  while (Date.now() - t0 < 190_000) {
    await signIn(page, "dispatch@alamo-florist.test");
    for (const f of ["/app/hq", "/app/finance", "/app/ops", "/app/health", "/app/economics", "/app/courier"]) await page.goto(f);
    await signIn(page, "operator@territory-partner.test"); await page.goto("/app/merchant");
    await signIn(page, "finance@relaygrid.test"); await page.goto("/app/finance");
  }
  console.log(`DIAG ${V} sign-ins ${n}, stalls ${stalls}`);
});

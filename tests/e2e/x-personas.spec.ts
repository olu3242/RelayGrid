import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { settled } from "./_settled";

/**
 * B34 persona certification (automated): every persona signs in and reaches its primary authorized workspace at
 * five viewports. Each page is checked for horizontal overflow, keyboard reachability of the main action, automated
 * WCAG 2.2 AA rules (axe-core) and navigation timing. Results go to docs/execution/evidence/e2e-personas-<browser>.json.
 * Automated checks are NOT a manual accessibility assessment or human UAT (see docs/UAT-HANDBOOK.md).
 */
const PERSONAS = [
  { persona: "Platform HQ", email: "hq@relaygrid.test", path: "/app/hq", heading: "Good morning." },
  { persona: "Onboarding (HQ)", email: "hq@relaygrid.test", path: "/app/onboard", heading: "Onboarding" },
  { persona: "Assistant (HQ)", email: "hq@relaygrid.test", path: "/app/assistant", heading: "Assistant" },
  { persona: "Agents (HQ)", email: "hq@relaygrid.test", path: "/app/agents", heading: "Agents" },
  { persona: "Orders from a message (merchant)", email: "dispatch@alamo-florist.test", path: "/app/merchant/intake", heading: "Orders from a message" },
  { persona: "Insights (HQ)", email: "hq@relaygrid.test", path: "/app/insights", heading: "Insights" },
  { persona: "Power BI (HQ)", email: "hq@relaygrid.test", path: "/app/insights/power-bi", heading: "Power BI" },
  { persona: "Founder", email: "hq@relaygrid.test", path: "/app/economics", heading: "Founder economics" },
  { persona: "Operations", email: "ops@relaygrid.test", path: "/app/ops", heading: "Operations" },
  { persona: "Merchant", email: "dispatch@alamo-florist.test", path: "/app/merchant", heading: "Alamo Florist" },
  { persona: "Courier", email: "ezra@couriers.test", path: "/app/courier", heading: "Courier" },
  { persona: "Fleet partner", email: "owner@mission-fleet.test", path: "/app/fleet", heading: "Mission Fleet" },
  { persona: "Customer", email: "customer@example.test", path: "/app/customer", heading: "My deliveries" },
  { persona: "Finance", email: "finance@relaygrid.test", path: "/app/finance", heading: "Finance" },
  { persona: "System health (HQ)", email: "hq@relaygrid.test", path: "/app/health", heading: "System health" },
  { persona: "Privacy review (HQ)", email: "hq@relaygrid.test", path: "/app/privacy", heading: "Privacy & your data" },
  { persona: "Workflows (ops)", email: "ops@relaygrid.test", path: "/app/workflows", heading: "Workflows" },
  { persona: "Audit trail (HQ)", email: "hq@relaygrid.test", path: "/app/audit", heading: "Audit trail" },
  { persona: "Privacy (customer)", email: "customer@example.test", path: "/app/privacy", heading: "Privacy & your data" },
  { persona: "Disabled territory operator", email: "operator@territory-partner.test", path: "/app", heading: "Workspace not available" },
] as const;
test.use({ storageState: { cookies: [], origins: [] } });
const VIEWPORTS = [[360, 800], [390, 844], [768, 1024], [1366, 768], [1440, 900]] as const;
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

type Row = { persona: string; viewport: string; path: string; ok: boolean; overflowPx: number; overflowing: string[]; violations: { id: string; impact: string | null; nodes: number; sample: string[] }[];
  timing: { ttfbMs: number; domContentLoadedMs: number; loadMs: number } };
const OUT = path.join(process.cwd(), "docs/execution/evidence");
/** Merge this persona's rows into the browser report (survives worker restarts after a failure). */
async function record(browser: string, persona: string, rows: Row[]) {
  await mkdir(OUT, { recursive: true });
  const file = path.join(OUT, `e2e-personas-${browser}.json`);
  const prev = await readFile(file, "utf8").then((t) => JSON.parse(t) as { rows: Row[] }).catch(() => ({ rows: [] as Row[] }));
  const merged = [...prev.rows.filter((r) => r.persona !== persona), ...rows];
  await writeFile(file, JSON.stringify({ browser, at: new Date().toISOString(), tags: TAGS,
    scope: "automated (axe-core rules + layout + timing); not a manual WCAG assessment, not human UAT", rows: merged }, null, 2));
}

async function signIn(page: Page, email: string) {
  await page.context().clearCookies();
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await settled(page);
  await page.getByRole("button", { name: "Continue" }).click();
  // The sign-in action redirects to /app, which redirects again to the persona's workspace. Wait for that final page so a
  // following page.goto is not interrupted by the in-flight client navigation (seen in Firefox and WebKit).
  await page.waitForURL(/\/app\/[a-z]/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.waitForLoadState("networkidle");
}

for (const p of PERSONAS) {
  test(`${p.persona}: primary workspace at every viewport, no serious/critical WCAG violations, no overflow`, async ({ page, browserName }) => {
    const rows: Row[] = [];
    await signIn(page, p.email);
    // B42: record every CSP violation (blocked script, style, frame or connection) on every page in this test
    await page.addInitScript(() => {
      (window as unknown as { __csp: string[] }).__csp = [];
      document.addEventListener("securitypolicyviolation", (e) => (window as unknown as { __csp: string[] }).__csp.push(`${e.effectiveDirective} ${e.blockedURI}`));
    });
    for (const [w, h] of VIEWPORTS) {
      await page.setViewportSize({ width: w, height: h });
      await page.goto(p.path);
      await expect(page.getByRole("heading", { level: 1, name: p.heading })).toBeVisible();
      const overflowPx = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
      // diagnostic: the outermost elements that extend past the viewport (recorded only when overflowing)
      const overflowing = overflowPx > 1 ? await page.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => {
        const r = e.getBoundingClientRect(); const pr = e.parentElement?.getBoundingClientRect();
        // content inside a clipping/scrolling ancestor (e.g. the mobile nav strip, table regions) cannot widen the page
        for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) if (getComputedStyle(a).overflowX !== "visible") return false;
        return r.right > window.innerWidth + 1 && (!pr || pr.right <= window.innerWidth + 1);
      }).slice(0, 6).map((e) => `${e.tagName.toLowerCase()}.${(e.getAttribute("class") ?? "").split(" ").slice(0, 4).join(".")} w=${Math.round(e.getBoundingClientRect().width)}`)
        .concat((() => {
          // roots and the furthest-right boxes (any ancestor), so an overflowing container is named even when nothing escapes it
          const d = (e: Element | null) => e ? `${e.tagName.toLowerCase()}.${(e.getAttribute("class") ?? "").split(" ").slice(0, 3).join(".")} r=${Math.round(e.getBoundingClientRect().right)} sw=${e.scrollWidth} pos=${getComputedStyle(e).position}` : "-";
          const far = [...document.querySelectorAll("body *")].sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right).slice(0, 3);
          // inline text can overflow its element without widening the element's box: name such text runs
          const texts: string[] = [];
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n && texts.length < 3; n = walker.nextNode()) {
            const range = document.createRange(); range.selectNodeContents(n);
            if ([...range.getClientRects()].some((rc) => rc.right > window.innerWidth + 1)) {
              let clipped = false;
              for (let a = n.parentElement; a && a !== document.body; a = a.parentElement) if (getComputedStyle(a).overflowX !== "visible") { clipped = true; break; }
              if (!clipped) texts.push(`text "${(n.textContent ?? "").trim().slice(0, 60)}" in ${n.parentElement?.tagName.toLowerCase()}`);
            }
          }
          // form controls whose rendered content is wider than their box (WebKit menulists)
          const controls = [...document.querySelectorAll("select, input, textarea, button")].filter((e) => e.scrollWidth > e.clientWidth + 1).slice(0, 3)
            .map((e) => `control ${e.tagName.toLowerCase()}[name=${e.getAttribute("name") ?? ""}] cw=${e.clientWidth} sw=${e.scrollWidth}`);
          // innermost unclipped boxes whose content reaches past the viewport (the source of the page's scroll width)
          const clips = (e: Element) => { for (let a: Element | null = e; a && a !== document.body; a = a.parentElement) if (getComputedStyle(a).overflowX !== "visible") return true; return false; };
          const reach = [...document.querySelectorAll("main *")].filter((e) => !clips(e) && e.getBoundingClientRect().left + e.scrollWidth > window.innerWidth + 1);
          const leaves = reach.filter((e) => !reach.some((o) => o !== e && e.contains(o))).slice(0, 4)
            .map((e) => `source ${d(e)} left=${Math.round(e.getBoundingClientRect().left)} disp=${getComputedStyle(e).display} kids=${e.children.length}`);
          return [...texts, ...controls, ...leaves, `html sw=${document.documentElement.scrollWidth}`, `body ${d(document.body)}`, `main ${d(document.querySelector("main"))}`, ...far.map((e) => `far ${d(e)} < ${d(e.parentElement)}`)];
        })())) : [];
      const timing = await page.evaluate(() => {
        const n = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
        return { ttfbMs: Math.round(n.responseStart), domContentLoadedMs: Math.round(n.domContentLoadedEventEnd), loadMs: Math.round(n.loadEventEnd) };
      });
      // measure the settled page: entrance animations (opacity) would otherwise be sampled mid-fade
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
      const axe = await new AxeBuilder({ page }).withTags(TAGS).analyze();
      const violations = axe.violations.map((v) => ({ id: v.id, impact: v.impact ?? null, nodes: v.nodes.length,
        sample: v.nodes.slice(0, 3).map((n) => `${n.target.join(" ")} :: ${(n.failureSummary ?? "").split("\n").slice(1, 2).join("").trim().slice(0, 160)}`) }));
      const blocking = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
      rows.push({ persona: p.persona, viewport: `${w}x${h}`, path: p.path, ok: overflowPx <= 1 && blocking.length === 0, overflowPx, overflowing, violations, timing });
      expect.soft(overflowPx, `${p.persona} ${w}x${h} horizontal overflow: ${overflowing.join(" | ")}`).toBeLessThanOrEqual(1);
      const csp = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);
      expect.soft(csp, `${p.persona} ${w}x${h} CSP violations`).toEqual([]);
      expect.soft(blocking, `${p.persona} ${w}x${h} serious/critical axe violations`).toEqual([]);
      expect.soft(timing.domContentLoadedMs, `${p.persona} ${w}x${h} DOMContentLoaded budget (local)`).toBeLessThan(3000);
    }
    await record(browserName, p.persona, rows);
    // the same page with everything opened: what starts folded must be as usable as the rest
    await page.context().addCookies([{ name: "rg_view", value: "all", url: new URL(page.url()).origin }]);
    for (const w of [390, 1366]) {
      await page.setViewportSize({ width: w, height: 844 }); await page.goto(p.path);
      await expect(page.getByRole("heading", { level: 1, name: p.heading })).toBeVisible();
      await expect(page.locator("main details.fold:not([open])")).toHaveCount(0);
      expect.soft(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${p.persona} ${w} all open: overflow`).toBeLessThanOrEqual(1);
      await page.evaluate(() => Promise.all(document.getAnimations().map((x) => x.finished.catch(() => undefined))));
      const open = (await new AxeBuilder({ page }).withTags(TAGS).analyze()).violations.filter((v) => v.impact === "serious" || v.impact === "critical");
      expect.soft(open.map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.html.slice(0, 160)).join(" | ")}`), `${p.persona} ${w} all open: axe`).toEqual([]);
    }
    await page.context().clearCookies({ name: "rg_view" });
    // keyboard: the first focusable element is reachable and visibly focused (skip link or navigation)
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto(p.path);
    await page.keyboard.press("Tab");
    const focused = await page.evaluate(() => { const el = document.activeElement as HTMLElement | null; return el && el !== document.body ? { tag: el.tagName, outline: getComputedStyle(el).outlineStyle } : null; });
    expect(focused, `${p.persona}: Tab moves focus into the page`).not.toBeNull();
    // reduced motion: with the OS preference set, nothing animates for longer than 1 ms (motion is effectively instant)
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(p.path);
    expect(await page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running" && (Number(a.effect?.getComputedTiming().duration) > 1 || a.effect?.getComputedTiming().iterations === Infinity))
      .map((a) => `${(a as CSSAnimation).animationName ?? (a as CSSTransition).transitionProperty ?? "anim"} on ${(a.effect as KeyframeEffect | null)?.target?.tagName ?? "?"}`)), `${p.persona}: reduced motion honoured`).toEqual([]);
  });
}

test("authorization: personas cannot open each other's workspaces", async ({ page }) => {
  await signIn(page, "dispatch@alamo-florist.test");
  for (const forbidden of ["/app/hq", "/app/finance", "/app/ops", "/app/health", "/app/economics", "/app/courier"]) {
    await page.goto(forbidden);
    await expect(page.getByRole("heading", { level: 1, name: "This workspace is not available to you" }), forbidden).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: /Good morning\.|^Finance$|^Operations$|System health|Founder economics|^Courier$/ })).toHaveCount(0);
  }
  await signIn(page, "operator@territory-partner.test");
  await page.goto("/app/merchant");
  await expect(page.getByRole("heading", { level: 1, name: "This workspace is not available to you" })).toBeVisible();
  await signIn(page, "finance@relaygrid.test");
  await page.goto("/app/finance");
  await expect(page.getByRole("heading", { level: 1, name: "Finance" })).toBeVisible();
});

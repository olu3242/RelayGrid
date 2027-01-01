import type { Page } from "@playwright/test";

/**
 * Wait until a freshly loaded page has been on screen for a moment before the first click.
 * CI's Firefox sometimes drops the mouse press (the page receives the release but never the press, so no click exists) when a
 * test clicks within ~100 ms of a load. Measured in CI on sign-in: 22 of 1,602 clicks lost without this wait, on `main` as on a
 * feature branch; 0 of 528 with it. The browser drops the press before the page sees it, and a second click always worked. This
 * waits once; it never retries a click, so a button that really does nothing still fails its test.
 */
export async function settled(page: Page) {
  await page.evaluate(() => new Promise<void>((done) => {
    let frames = 0;
    const tick = () => (++frames > 10 && performance.now() > 300 ? done() : requestAnimationFrame(tick));
    tick();
  }));
}

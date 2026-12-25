import { defineConfig, devices } from "@playwright/test";

// Run via `npm run test:e2e` (scripts/with-db.sh provides an ephemeral, seeded local database). Requires `npm run build` first.
const PORT = Number(process.env.E2E_PORT ?? 3100);
// The simulated provider webhook refuses without a secret (503). E2E signs its own test callbacks with this local-only value.
process.env.PAYMENTS_WEBHOOK_SECRET ??= "e2e-local-webhook-secret";
export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: { baseURL: `http://127.0.0.1:${PORT}`, trace: "off", screenshot: "only-on-failure" },
  // Chromium runs every spec. Firefox/WebKit (B34 cross-browser) run only the persona/accessibility and photo specs and are opt-in via
  // E2E_BROWSERS=firefox,webkit because their binaries are installed only in CI (`npx playwright install --with-deps firefox webkit`).
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    ...(process.env.E2E_BROWSERS ?? "").split(",").map((b) => b.trim()).filter((b) => b === "firefox" || b === "webkit")
      .map((b) => ({ name: b, testMatch: /x-(personas|photo)\.spec\.ts/, use: { ...devices[b === "firefox" ? "Desktop Firefox" : "Desktop Safari"] } })),
  ],
  webServer: { command: `npx next start -p ${PORT} -H 127.0.0.1`, url: `http://127.0.0.1:${PORT}/`, reuseExistingServer: false, timeout: 60_000, stdout: "pipe", stderr: "pipe" },
});

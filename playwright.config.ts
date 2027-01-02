import { defineConfig, devices } from "@playwright/test";

// Run via `npm run test:e2e` (scripts/with-db.sh provides an ephemeral, seeded local database). Requires `npm run build` first.
const PORT = Number(process.env.E2E_PORT ?? 3100);
// The simulated provider webhook refuses without a secret (503). E2E signs its own test callbacks with this local-only value.
process.env.PAYMENTS_WEBHOOK_SECRET ??= "e2e-local-webhook-secret";
// The AI features reach a stand-in on this machine (tests/fake-model.mjs). They stay off until a test turns them on, as in a real installation.
const MODEL = PORT + 400;
const AI = { INFERENCE_PROVIDER: "anthropic", INFERENCE_MODEL: "test-model", INFERENCE_INPUT_USD_PER_MTOK: "1", INFERENCE_OUTPUT_USD_PER_MTOK: "5", ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${MODEL}` };
export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  // "Show everything on each page": a person's own choice, so these suites reach every control. What starts folded is covered by x-personas and y-layout.
  use: { storageState: { cookies: [{ name: "rg_view", value: "all", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" as const }], origins: [] }, baseURL: `http://127.0.0.1:${PORT}`, trace: "off", screenshot: "only-on-failure" },
  // Chromium runs every spec. Firefox/WebKit (B34 cross-browser) run only the persona/accessibility and photo specs and are opt-in via
  // E2E_BROWSERS=firefox,webkit because their binaries are installed only in CI (`npx playwright install --with-deps firefox webkit`).
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    ...(process.env.E2E_BROWSERS ?? "").split(",").map((b) => b.trim()).filter((b) => b === "firefox" || b === "webkit")
      .map((b) => ({ name: b, testMatch: /x-(personas|photo)\.spec\.ts/, use: { ...devices[b === "firefox" ? "Desktop Firefox" : "Desktop Safari"] } })),
  ],
  webServer: [{ command: `node tests/fake-model.mjs ${MODEL}`, url: `http://127.0.0.1:${MODEL}/`, reuseExistingServer: false, timeout: 20_000 }, { env: AI, command: `npx next start -p ${PORT} -H 127.0.0.1`, url: `http://127.0.0.1:${PORT}/`, reuseExistingServer: false, timeout: 60_000, stdout: "pipe", stderr: "pipe" }],
});

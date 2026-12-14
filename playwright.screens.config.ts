import { defineConfig, devices } from "@playwright/test";
import base from "./playwright.config";

// Screenshot capture (not part of the test gate): replays the E2E pilot day, then photographs each workspace
// with the records it produced. Run: npm run build && scripts/with-db.sh npx playwright test -c playwright.screens.config.ts
export default defineConfig({
  ...base,
  testDir: "tests",
  testMatch: ["e2e/pilot.spec.ts", "screens/capture.spec.ts"],
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, reducedMotion: "reduce" } }],
});

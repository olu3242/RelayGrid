import { defineConfig, devices } from "@playwright/test";

// `npm run test:launch`: a new business from an EMPTY migrated database, with hosted sign-in. Only Supabase Auth and the geocoder are stand-ins.
const PORT = 3110, FAKE = 3111, SECRET = "launch-test-jwt-secret-not-a-real-one-000";
process.env.LAUNCH_FAKE_URL = `http://127.0.0.1:${FAKE}`;
const APP = { SUPABASE_URL: `http://127.0.0.1:${FAKE}`, SUPABASE_ANON_KEY: "anon", SUPABASE_JWT_SECRET: SECRET, SUPABASE_SERVICE_ROLE_KEY: "not-used-by-this-test", AUTH_SITE_URL: `http://127.0.0.1:${PORT}`,
  GEOCODER: "nominatim", GEOCODER_URL: `http://127.0.0.1:${FAKE}`, DATABASE_POOL_MAX: process.env.DATABASE_POOL_MAX ?? "1" };
process.env.LAUNCH_APP_ENV = JSON.stringify(APP);          // the test starts the worker with the same settings
export default defineConfig({
  testDir: "tests/launch", workers: 1, retries: 0, reporter: [["list"]], timeout: 90_000,
  use: { actionTimeout: 8_000, navigationTimeout: 15_000, baseURL: `http://127.0.0.1:${PORT}`, trace: "off", screenshot: "only-on-failure", ...devices["Desktop Chrome"] },
  webServer: [
    { command: "npx tsx tests/launch/fake-providers.ts", url: `http://127.0.0.1:${FAKE}/outbox`, reuseExistingServer: false, env: { FAKE_PORT: String(FAKE), FAKE_JWT_SECRET: SECRET, FAKE_SITE: `http://127.0.0.1:${PORT}` } },
    { command: `npx next start -p ${PORT} -H 127.0.0.1`, url: `http://127.0.0.1:${PORT}/`, reuseExistingServer: false, timeout: 60_000,
      env: APP },
  ],
});

import { defineConfig, devices } from "@playwright/test";

// `npm run test:launch`: a new business from an EMPTY migrated database, with hosted sign-in. Supabase Auth, the geocoder and (B115) the outside providers are stand-ins.
const PORT = 3110, FAKE = 3111, SECRET = "launch-test-jwt-secret-not-a-real-one-000";
process.env.LAUNCH_FAKE_URL = `http://127.0.0.1:${FAKE}`;
const APP = { SUPABASE_URL: `http://127.0.0.1:${FAKE}`, SUPABASE_ANON_KEY: "anon", SUPABASE_JWT_SECRET: SECRET, SUPABASE_SERVICE_ROLE_KEY: "not-used-by-this-test", AUTH_SITE_URL: `http://127.0.0.1:${PORT}`,
  GEOCODER: "nominatim", GEOCODER_URL: `http://127.0.0.1:${FAKE}`,
  EMAIL_PROVIDER: "resend", RESEND_API_KEY: "re_test", EMAIL_FROM: "RelayGrid <updates@example.test>", RESEND_API_URL: `http://127.0.0.1:${FAKE}`,
  SMS_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: "test", SMS_FROM: "+12105550100", TWILIO_API_URL: `http://127.0.0.1:${FAKE}`,
  STRIPE_TEST_SECRET_KEY: "sk_test_launch", STRIPE_TEST_WEBHOOK_SECRET: "whsec_launch", STRIPE_API_URL: `http://127.0.0.1:${FAKE}`,
  CHECKR_TEST_API_KEY: "ck_launch", CHECKR_TEST_PACKAGE: "test_pro", CHECKR_API_URL: `http://127.0.0.1:${FAKE}`, UPTIME_SECRET: "launch-uptime-key-0000000000000000", WEBHOOK_SIGNING_KEY: "launch-signing-key-not-a-real-one-00",
  DATABASE_POOL_MAX: process.env.DATABASE_POOL_MAX ?? "1" };
process.env.LAUNCH_APP_ENV = JSON.stringify(APP);          // the test starts the worker with the same settings
export default defineConfig({
  testDir: "tests/launch", workers: 1, retries: 0, reporter: [["list"]], timeout: 90_000,
  // "Show everything on each page": a person's own choice, so these suites reach every control. What starts folded is covered by tests/e2e/x-personas and y-layout.
  use: { storageState: { cookies: [{ name: "rg_view", value: "all", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" as const }], origins: [] }, actionTimeout: 8_000, navigationTimeout: 15_000, baseURL: `http://127.0.0.1:${PORT}`, trace: "off", screenshot: "only-on-failure", ...devices["Desktop Chrome"] },
  webServer: [
    { command: "npx tsx tests/launch/fake-providers.ts", url: `http://127.0.0.1:${FAKE}/outbox`, reuseExistingServer: false, env: { FAKE_PORT: String(FAKE), FAKE_JWT_SECRET: SECRET, FAKE_SITE: `http://127.0.0.1:${PORT}`, FAKE_STRIPE_SECRET: APP.STRIPE_TEST_WEBHOOK_SECRET, FAKE_CHECKR_KEY: APP.CHECKR_TEST_API_KEY } },
    { command: `npx next start -p ${PORT} -H 127.0.0.1`, url: `http://127.0.0.1:${PORT}/`, reuseExistingServer: false, timeout: 60_000,
      env: APP },
  ],
});

/**
 * B81 provider readiness report: one row per adapter from this process's configuration NAMES (never values).
 * "CONFIGURED_UNVERIFIED" means the adapter would start, not that it works against the provider. Hosted verification is
 * scripts/hosted/verify-readonly.ts and stays BLOCKED until BLK-001 is lifted.
 *
 *   npx tsx scripts/hosted/provider-readiness.ts            # prints the table, writes docs/execution/evidence/provider-readiness.json
 */
import { writeFileSync } from "node:fs";
import { providerReadiness } from "../../src/server/services/provider-readiness";

const rows = providerReadiness(process.env);
const out = { generated_by: "scripts/hosted/provider-readiness.ts", generated_at: new Date().toISOString(), app_env: process.env.APP_ENV ?? "local",
  hosted_verified: 0, note: "configuration readiness only; no provider was contacted", rows };
writeFileSync("docs/execution/evidence/provider-readiness.json", JSON.stringify(out, null, 2) + "\n");
for (const r of rows) console.log(`${r.adapter.padEnd(20)} ${r.status.padEnd(22)} ${r.mode.padEnd(14)} ${r.blocker ?? ""}`);

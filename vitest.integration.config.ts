import { defineConfig } from "vitest/config";
import path from "node:path";

// B57: each file gets its own database cloned from the seeded template (tests/integration/_isolate.ts), so files are
// independent: order is shuffled on every run (seed printed by vitest) to keep it that way. Set RG_TEST_PARALLEL=1 to run
// files in parallel.
export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: {
    include: ["tests/integration/**/*.test.ts"], environment: "node", setupFiles: ["tests/integration/_isolate.ts"],
    fileParallelism: process.env.RG_TEST_PARALLEL === "1", sequence: { shuffle: { files: true, tests: false } },
    testTimeout: 30000, hookTimeout: 60000,
  },
});

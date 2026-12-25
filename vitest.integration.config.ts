import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import path from "node:path";

// The suites share one seeded database and some depend on earlier state (G49 then B53 run last): run files in path order,
// not vitest's default (failed/slow first), so a failure cannot reorder and cascade into unrelated suites.
class PathOrder extends BaseSequencer {
  override async sort(files: TestSpecification[]) { return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId)); }
}

export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: { include: ["tests/integration/**/*.test.ts"], environment: "node", fileParallelism: false, sequence: { sequencer: PathOrder }, testTimeout: 30000, hookTimeout: 30000 },
});

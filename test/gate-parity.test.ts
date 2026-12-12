import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GATE_CHECKS } from "#scripts/gate-checks.ts";

const ROOT = join(import.meta.dir, "..");

/**
 * Conductor holds itself to the rules it gives every project, and to no others.
 * A check that only runs here is either a rule every project is missing, or a
 * rule without a reason: it goes into the rulebook or it goes away.
 */
describe("Conductor's own gate", () => {
  test("is the check every project gets, and the formatter", () => {
    expect(GATE_CHECKS).toEqual([
      ["bun", "run", "lint:conductor-check"],
      ["bunx", "biome", "check", "."],
    ]);
    const scripts: unknown = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(scripts).toMatchObject({
      scripts: { "lint:conductor-check": "bun bin/conductor.ts check . --ref HEAD" },
    });
  });

  test("no step of the build may fail without failing it", () => {
    const workflowDir = join(ROOT, ".github", "workflows");
    for (const name of readdirSync(workflowDir)) {
      expect(readFileSync(join(workflowDir, name), "utf8")).not.toMatch(/continue-on-error\s*:\s*true/);
    }
  });
});

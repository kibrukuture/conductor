import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { describeScope, runConductorCheck } from "#src/capabilities/enforcement/index.ts";
import { fixtureRepo } from "#test/enforcement-fixtures.ts";
import { HOSTILE_PROJECTS } from "#test/hostile-projects.ts";

describe("twelve projects that try to get past the check", () => {
  for (const project of HOSTILE_PROJECTS) {
    test(`${project.name}: ${project.trick}`, () => {
      const root = fixtureRepo(project.files);
      const verdict = runConductorCheck(root, { ref: "HEAD" });
      rmSync(root, { recursive: true, force: true });
      const found = verdict.diagnostics.map((entry) => `${entry.ruleId} ${entry.file}:${entry.line}`).toSorted();
      // Everything that is wrong, and nothing that is not.
      expect(found).toEqual([...project.findings]);
      expect(project.findings.length).toBeGreaterThan(1);
    });
  }

  test("a verdict names every app it judged and every language it did not", () => {
    const mixed = HOSTILE_PROJECTS.find((project) => project.name === "06-mixed-house");
    const root = fixtureRepo(mixed?.files ?? {});
    const text = describeScope(runConductorCheck(root, { ref: "HEAD" }));
    rmSync(root, { recursive: true, force: true });
    expect(text).toContain("4 apps: . (server, 1), apps/page (browser, 1), apps/phone (phone, 1), packages/kit");
    expect(text).toContain("Not checked, because Conductor has no rules for them: 1 HTML, 1 Python, 1 Swift.");
  });
});

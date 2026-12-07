import { describe, expect, test } from "bun:test";
import { resolveImport, scanDependencies } from "#scripts/structure.ts";

describe("structure dependency resolution", () => {
  test("package aliases resolve to repository files", () => {
    expect(resolveImport("src/index.ts", "#src/shared/core.ts")).toBe("src/shared/core.ts");
    expect(resolveImport("test/example.test.ts", "#test/helpers.ts")).toBe("test/helpers.ts");
    expect(resolveImport("bench/compaction-report.ts", "#bench/compaction.ts")).toBe("bench/compaction.ts");
    expect(resolveImport("test/naming.test.ts", "#scripts/naming-rules.ts")).toBe("scripts/naming-rules.ts");
  });

  test("relative specifiers still resolve", () => {
    expect(resolveImport("scripts/structure.ts", "./naming-rules.ts")).toBe("scripts/naming-rules.ts");
    expect(resolveImport("scripts/structure.ts", "./naming-rules")).toBe("scripts/naming-rules.ts");
  });

  test("bare packages and unresolved aliases resolve to nothing", () => {
    expect(resolveImport("src/index.ts", "node:fs")).toBeNull();
    expect(resolveImport("src/index.ts", "@babel/parser")).toBeNull();
    expect(resolveImport("src/index.ts", "#other/x.ts")).toBeNull();
    expect(resolveImport("src/index.ts", "#src/shared/missing.ts")).toBeNull();
  });

  test("the real dependency graph is not empty", () => {
    const report = scanDependencies([
      { path: "src/index.ts" },
      { path: "src/engine/service.ts" },
      { path: "src/capabilities/truth/application/land-plan.ts" },
      { path: "scripts/structure.ts" },
    ]);
    expect(report.error).toBeNull();
    expect(report.violations).toEqual([]);
    expect(report.edgeCount).toBeGreaterThan(10);
  });

  test("an empty file set is a named error, not a silent pass", () => {
    const report = scanDependencies([]);
    expect(report.error).toBe("dependency scan found no modules");
    expect(report.edgeCount).toBe(0);
  });
});

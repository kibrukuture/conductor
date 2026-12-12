import { describe, expect, test } from "bun:test";
import {
  checkFileCohesion,
  checkFolderCohesion,
  checkShallowFile,
  exportedNames,
  shallowSplit,
} from "#scripts/naming-rules.ts";

const file = "src/capabilities/plans/application/plan-lifecycle.ts";

describe("file cohesion", () => {
  test("one concept passes regardless of export count", () => {
    const source = `
      export function createPlan() { return 1; }
      export function getPlan() { return 2; }
      export function updatePlan() { return 3; }
    `;
    expect(checkFileCohesion(source, file)).toBeNull();
  });

  test("four unrelated concepts in one file fail", () => {
    const source = `
      export function createPlan() { return 1; }
      export function beginRun() { return 2; }
      export function openSession() { return 3; }
      export function captureScreenshot() { return 4; }
    `;
    const violation = checkFileCohesion(source, file);
    expect(violation?.rule).toBe("cohesion");
    expect(violation?.message).toContain("one concept per file");
  });

  test("export lists count like export declarations", () => {
    const source = `
      const createPlan = 1;
      const beginRun = 2;
      const openSession = 3;
      const captureScreenshot = 4;
      export { createPlan, beginRun, openSession, captureScreenshot };
    `;
    expect(exportedNames(source)).toHaveLength(4);
    expect(checkFileCohesion(source, file)?.rule).toBe("cohesion");
  });
});

describe("folder cohesion", () => {
  test("a folder spanning more than six concepts fails", () => {
    const folder = "src/capabilities/mixed/application";
    const files = [
      {
        file: `${folder}/one.ts`,
        source: `export function createPlan() {}
          export function createStep() {}
          export function beginRun() {}
          export function openSession() {}`,
      },
      {
        file: `${folder}/two.ts`,
        source: `export function chooseModel() {}
          export function recordArtifact() {}
          export function ingestEvent() {}
          export function createWorkspace() {}`,
      },
    ];
    const violations = checkFolderCohesion(files);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule).toBe("folder-cohesion");
    expect(violations[0]?.message).toContain("8 concepts");
  });

  test("a focused folder passes", () => {
    const folder = "src/capabilities/plans/application";
    const files = [
      { file: `${folder}/one.ts`, source: "export function createPlan() {}" },
      { file: `${folder}/two.ts`, source: "export function updatePlan() {}" },
    ];
    expect(checkFolderCohesion(files)).toEqual([]);
  });
});

describe("shallow-split guard", () => {
  test("a proposed split needs two exports per module, at any length", () => {
    const bad = shallowSplit([
      { path: "deep.ts", exports: 2, lines: 120 },
      { path: "wrapper.ts", exports: 1, lines: 120 },
      { path: "tiny.ts", exports: 3, lines: 4 },
    ]);
    expect(bad.map((module) => module.path)).toEqual(["wrapper.ts"]);
  });

  test("a single-export re-export is reported at any length; index files are not", () => {
    const source = 'export { createPlan } from "./plans";';
    expect(checkShallowFile(source, "src/capabilities/plans/a.ts")?.rule).toBe("shallow");
    expect(checkShallowFile(source, "src/capabilities/plans/index.ts")).toBeNull();
    expect(
      checkShallowFile(
        `${Array.from({ length: 500 }, (_, index) => `import { x${index} } from "./x${index}.ts";`).join("\n")}\n${source}`,
        "src/capabilities/plans/b.ts",
      )?.rule,
    ).toBe("shallow");
  });
});

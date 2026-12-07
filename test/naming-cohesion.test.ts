import { describe, expect, test } from "bun:test";
import {
  type Commit,
  checkCoChange,
  checkFileCohesion,
  checkFolderCohesion,
  checkShallowFile,
  coChangeShare,
  exportedNames,
  folderPrefixOf,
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
  test("a proposed split needs two exports and eighty lines per module", () => {
    const bad = shallowSplit([
      { path: "deep.ts", exports: 2, lines: 120 },
      { path: "wrapper.ts", exports: 1, lines: 120 },
      { path: "tiny.ts", exports: 3, lines: 40 },
    ]);
    expect(bad.map((module) => module.path)).toEqual(["wrapper.ts", "tiny.ts"]);
  });

  test("a shallow file is reported, index files are not", () => {
    const source = 'export { createPlan } from "./plans";';
    expect(checkShallowFile(source, "src/capabilities/plans/a.ts", 40)?.rule).toBe("shallow");
    expect(checkShallowFile(source, "src/capabilities/plans/index.ts", 40)).toBeNull();
    expect(checkShallowFile(source, "src/capabilities/plans/a.ts", 120)).toBeNull();
  });
});

describe("co-change", () => {
  const target = "src/capabilities/plans/application/plan-lifecycle.ts";
  const sibling = "src/capabilities/plans/application/verification.ts";
  const stranger = "src/runtime/oauth.ts";

  test("a long file that changes with strangers is reported", () => {
    const commits: Commit[] = [
      { files: [target, sibling] },
      { files: [target, stranger] },
      { files: [target, stranger] },
      { files: [target, stranger] },
    ];
    const share = coChangeShare(target, commits, "src/capabilities/plans/");
    expect(share.share).toBeCloseTo(0.25);
    const violation = checkCoChange(target, 450, commits, "src/capabilities/plans/");
    expect(violation?.rule).toBe("co-change");
    expect(violation?.message).toContain("25%");
  });

  test("a long file that changes with its folder passes", () => {
    const commits: Commit[] = Array.from({ length: 5 }, () => ({ files: [target, sibling] }));
    expect(checkCoChange(target, 450, commits, "src/capabilities/plans/")).toBeNull();
  });

  test("short files and thin histories are not judged", () => {
    const commits: Commit[] = [{ files: [target, stranger] }];
    expect(checkCoChange(target, 200, commits, "src/capabilities/plans/")).toBeNull();
    expect(checkCoChange(target, 450, commits, "src/capabilities/plans/")).toBeNull();
  });

  test("the folder prefix stops at the capability", () => {
    expect(folderPrefixOf(target)).toBe("src/capabilities/plans/");
    expect(folderPrefixOf("src/engine/service.ts")).toBe("src/engine/");
    expect(folderPrefixOf("src/index.ts")).toBe("src/");
  });
});

import { describe, expect, test } from "bun:test";
import {
  type Commit,
  checkCoChange,
  checkCoChangeRegression,
  checkFileCohesion,
  checkFolderCohesion,
  checkShallowFile,
  coChangeShare,
  exportedNames,
  folderPrefixOf,
  isSweep,
  recordedShare,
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

describe("co-change", () => {
  const target = "src/capabilities/plans/application/plan-lifecycle.ts";
  const sibling = "src/capabilities/plans/application/verification.ts";
  const stranger = "src/runtime/notify.ts";

  test("a file whose changes mostly land with strangers is reported", () => {
    const commits: Commit[] = [
      { files: [target, sibling] },
      { files: [target, stranger] },
      { files: [target, stranger] },
      { files: [target, stranger] },
    ];
    const share = coChangeShare(target, commits, "src/capabilities/plans/");
    expect(share.share).toBeCloseTo(0.25);
    const violation = checkCoChange(target, commits, "src/capabilities/plans/");
    expect(violation?.rule).toBe("co-change");
    expect(violation?.message).toContain("25%");
    expect(violation?.share).toBeCloseTo(0.25);
  });

  test("a sweep across five capabilities counts neither for nor against a file", () => {
    const sweep: Commit = {
      files: [
        target,
        ...["runs", "models", "events", "sessions", "truth"].map((name) => `src/capabilities/${name}/a.ts`),
      ],
    };
    expect(isSweep(sweep)).toBe(true);
    expect(isSweep({ files: [target, stranger] })).toBe(false);
    const commits: Commit[] = [{ files: [target, sibling] }, { files: [target, stranger] }, sweep, sweep];
    expect(coChangeShare(target, commits, "src/capabilities/plans/")).toEqual({ commits: 2, together: 1, share: 0.5 });
  });

  test("a file that changes with its folder passes at any size", () => {
    const commits: Commit[] = Array.from({ length: 5 }, () => ({ files: [target, sibling] }));
    expect(checkCoChange(target, commits, "src/capabilities/plans/")).toBeNull();
  });

  test("a majority of local changes passes", () => {
    const commits: Commit[] = [
      { files: [target, sibling] },
      { files: [target, sibling] },
      { files: [target, stranger] },
    ];
    expect(checkCoChange(target, commits, "src/capabilities/plans/")).toBeNull();
  });

  test("thin histories are not judged", () => {
    const commits: Commit[] = [{ files: [target, stranger] }];
    expect(checkCoChange(target, commits, "src/capabilities/plans/")).toBeNull();
  });

  test("a change that breaks a cohesive file is reported", () => {
    const violation = checkCoChangeRegression({ file: target, headShare: 0.45, headCommits: 20, baseShare: 0.55 });
    expect(violation?.rule).toBe("co-change");
    expect(violation?.message).toContain("55%");
    expect(violation?.message).toContain("45%");
  });

  test("drift that already existed at the base is not charged to the change", () => {
    expect(checkCoChangeRegression({ file: target, headShare: 0.3, headCommits: 20, baseShare: 0.4 })).toBeNull();
    expect(checkCoChangeRegression({ file: target, headShare: 0.5, headCommits: 20, baseShare: 0.78 })).toBeNull();
  });

  test("a base with no counted commit records nothing, so a first solo change passes", () => {
    const sweepOnly: Commit[] = [
      {
        files: [
          target,
          "src/capabilities/plans/a.ts",
          "src/capabilities/runs/b.ts",
          "src/capabilities/repairs/c.ts",
          "src/capabilities/truth/d.ts",
          "src/capabilities/steward/e.ts",
        ],
      },
    ];
    const base = coChangeShare(target, sweepOnly, folderPrefixOf(target));
    expect(base.commits).toBe(0);
    expect(recordedShare(base)).toBeNull();
    // The old code read this empty base as 100% and failed the change at 0%.
    expect(
      checkCoChangeRegression({ file: target, headShare: 0, headCommits: 1, baseShare: recordedShare(base) }),
    ).toBeNull();
    expect(recordedShare({ commits: 4, share: 0.75 })).toBe(0.75);
  });

  test("a new file must earn a local majority once it has a history", () => {
    expect(checkCoChangeRegression({ file: target, headShare: 0.4, headCommits: 3, baseShare: null })?.rule).toBe(
      "co-change",
    );
    expect(checkCoChangeRegression({ file: target, headShare: 0.6, headCommits: 3, baseShare: null })).toBeNull();
    expect(checkCoChangeRegression({ file: target, headShare: 0, headCommits: 2, baseShare: null })).toBeNull();
  });

  test("the folder prefix stops at the capability", () => {
    expect(folderPrefixOf(target)).toBe("src/capabilities/plans/");
    expect(folderPrefixOf("src/engine/service.ts")).toBe("src/engine/");
    expect(folderPrefixOf("src/index.ts")).toBe("src/");
  });
});

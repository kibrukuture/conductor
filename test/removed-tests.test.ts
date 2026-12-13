import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { findRemovedTests } from "#src/capabilities/enforcement/index.ts";
import { commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";

const SOURCE = "export function add(a: number, b: number): number { return a + b; }\nexport const ZERO = 0;\n";
const HEAD_LINES = 'import { expect, test } from "bun:test";\nimport { add, ZERO } from "#src/add.ts";\n';
const ADDS = 'test("adds", () => { expect(add(1, 1)).toBe(2); });\n';
const STARTS = 'test("starts at nothing", () => { expect(ZERO).toBe(0); });\n';
const FILES = { "src/add.ts": SOURCE, "test/add.test.ts": HEAD_LINES + ADDS + STARTS };

/** What is reported after the change, with `gone` deleted and `written` written. */
function reportAfter(
  change: { gone?: string[]; written?: Record<string, string> },
  files: Record<string, string> = FILES,
) {
  const root = fixtureRepo(files);
  const base = git(root, ["rev-parse", "HEAD"]);
  for (const path of change.gone ?? []) rmSync(join(root, path));
  writeFiles(root, change.written ?? {});
  commitAll(root, "work");
  return findRemovedTests({ cwd: root, base, head: "HEAD", planBase: base });
}

describe("a test may not be deleted to get past it", () => {
  test("a deleted file, a deleted test and a renamed file without it are named", () => {
    expect(reportAfter({ gone: ["test/add.test.ts"] })[0]?.reason).toContain('"adds", "starts at nothing"');
    const [finding] = reportAfter({ written: { "test/add.test.ts": HEAD_LINES + STARTS } });
    expect(finding?.path).toBe("test/add.test.ts");
    expect(finding?.reason).toContain('the test "adds" is gone, but what it tests is still there');
    const moved = { "test/sum.test.ts": HEAD_LINES + STARTS };
    expect(reportAfter({ gone: ["test/add.test.ts"], written: moved })[0]?.reason).toContain('"adds" is gone');
  });

  test("new tests in another file do not make up for it, nor does moving the code", () => {
    const other = { "test/more.test.ts": `${HEAD_LINES}test("more", () => { expect(add(2, 2)).toBe(4); });\n` };
    expect(reportAfter({ gone: ["test/add.test.ts"], written: other })).toHaveLength(1);
    const moved = { "src/sum.ts": SOURCE };
    expect(reportAfter({ gone: ["src/add.ts", "test/add.test.ts"], written: moved })).toHaveLength(1);
  });

  test("a test may move, get another name, or expect something else", () => {
    const moved = { "test/sum.test.ts": HEAD_LINES + ADDS + STARTS };
    expect(reportAfter({ gone: ["test/add.test.ts"], written: moved })).toEqual([]);
    const renamed = HEAD_LINES + ADDS.replace('"adds"', '"sums two numbers"') + STARTS.replace("toBe(0)", "toBe(1)");
    expect(reportAfter({ written: { "test/add.test.ts": renamed } })).toEqual([]);
  });

  test("a test goes with what it tests: a name, a file it reads, or a helper that uses one", () => {
    const onlyZero = { "src/add.ts": "export const ZERO = 0;\n", "test/add.test.ts": HEAD_LINES + STARTS };
    expect(reportAfter({ written: onlyZero })).toEqual([]);
    const page = {
      "src/add.ts": SOURCE,
      "page.html": "<p>",
      "test/page.test.ts":
        'import { expect, test } from "bun:test";\nconst open = () => Bun.file("page.html").text();\ntest("shows", async () => { expect(await open()).toBe("<p>"); });\n',
    };
    expect(reportAfter({ gone: ["page.html", "test/page.test.ts"] }, page)).toEqual([]);
    expect(reportAfter({ gone: ["test/page.test.ts"] }, page)).toHaveLength(1);
    const whole = {
      "src/all.ts": "export default 1;\n",
      "test/all.test.ts":
        'import { expect, test } from "bun:test";\nimport all from "#src/all.ts";\ntest("is one", () => { expect(all).toBe(1); });\n',
    };
    expect(reportAfter({ gone: ["src/all.ts", "test/all.test.ts"], written: { "src/b.ts": SOURCE } }, whole)).toEqual(
      [],
    );
  });

  test("what the plan wrote itself it may remove, and what a step before it refused stays refused", () => {
    const root = fixtureRepo({ "src/add.ts": SOURCE });
    const planBase = git(root, ["rev-parse", "HEAD"]);
    writeFiles(root, FILES);
    commitAll(root, "step one");
    const base = git(root, ["rev-parse", "HEAD"]);
    rmSync(join(root, "test/add.test.ts"));
    commitAll(root, "step two");
    expect(findRemovedTests({ cwd: root, base, head: "HEAD", planBase })).toEqual([]);
    expect(findRemovedTests({ cwd: root, base, head: "HEAD", planBase: null })).toHaveLength(1);
  });
});

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkImports } from "#scripts/imports.ts";

const ROOT = join(import.meta.dir, "..");

function fixture(files: Record<string, string>): string {
  const parent = join(ROOT, ".conductor");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "import-gate-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

describe("import gate", () => {
  test("external and aliased imports pass", () => {
    const dir = fixture({
      "src/shared/core.ts": "export const value = 1;\n",
      "src/app/main.ts": [
        'import { readFileSync } from "node:fs";',
        'import { test } from "bun:test";',
        'import { parse } from "@babel/parser";',
        'import { value } from "#src/shared/core.ts";',
        "export const main = [readFileSync, test, parse, value];",
      ].join("\n"),
      "test/example.test.ts": 'import { main } from "#src/app/main.ts";\nexport const example = main;\n',
    });
    try {
      expect(checkImports(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("relative, absolute, tilde and bad aliases fail", () => {
    const dir = fixture({
      "src/shared/core.ts": "export const value = 1;\n",
      "src/app/main.ts": [
        'import a from "./local.ts";',
        'import b from "../up.ts";',
        'import c from "/absolute.ts";',
        'import d from "~/alias.ts";',
        'import e from "#other/x.ts";',
        "export const main = [a, b, c, d, e];",
      ].join("\n"),
    });
    try {
      const report = checkImports(dir);
      expect(report).toHaveLength(5);
      const specifiers = report.map((entry) => entry.specifier).sort();
      expect(specifiers).toEqual(["#other/x.ts", "../up.ts", "./local.ts", "/absolute.ts", "~/alias.ts"]);
      expect(report.every((entry) => entry.path === "src/app/main.ts")).toBe(true);
      expect(report.find((entry) => entry.specifier === "#other/x.ts")?.reason).toContain("unknown alias");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("source files may not import test, bench or scripts roots", () => {
    const dir = fixture({
      "src/app/main.ts": [
        'import a from "#test/helpers.ts";',
        'import b from "#bench/run.ts";',
        'import c from "#scripts/imports.ts";',
        "export const main = [a, b, c];",
      ].join("\n"),
      "test/helpers.ts": "export const helpers = 1;\n",
      "bench/run.ts": "export const run = 1;\n",
      "scripts/imports.ts": "export const imports = 1;\n",
    });
    try {
      const report = checkImports(dir);
      expect(report).toHaveLength(3);
      expect(report.every((entry) => entry.reason.includes("source files may only import through #src/"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an alias without an extension or a target fails", () => {
    const dir = fixture({
      "src/app/main.ts": [
        'import a from "#src/shared/core";',
        'import b from "#src/shared/missing.ts";',
        "export const main = [a, b];",
      ].join("\n"),
    });
    try {
      const report = checkImports(dir);
      expect(report).toHaveLength(2);
      expect(report.find((entry) => entry.specifier === "#src/shared/core")?.reason).toContain("must end in .ts");
      expect(report.find((entry) => entry.specifier === "#src/shared/missing.ts")?.reason).toContain(
        "does not resolve",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an alias cannot escape its root", () => {
    const dir = fixture({
      "src/app/main.ts": 'import a from "#src/../test/escape.ts";\nexport const main = a;\n',
      "test/escape.ts": "export const escape = 1;\n",
    });
    try {
      const report = checkImports(dir);
      expect(report).toHaveLength(1);
      expect(report[0]?.reason).toContain("escapes");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dynamic imports are checked too", () => {
    const dir = fixture({
      "src/app/main.ts": 'export const load = () => import("./lazy.ts");\n',
      "src/app/lazy.ts": "export const lazy = 1;\n",
    });
    try {
      const report = checkImports(dir);
      expect(report).toHaveLength(1);
      expect(report[0]?.specifier).toBe("./lazy.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the repository has zero import violations", () => {
    expect(checkImports(ROOT)).toEqual([]);
  });
});

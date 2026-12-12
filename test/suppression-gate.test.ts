import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { asRecord } from "#src/shared/core.ts";

/**
 * The suppression gate. It fails when `src` still carries a bulk ESLint
 * suppression or an inline disable, so the exception cannot come back one
 * file at a time while the rest of the plan removes the baselines.
 */

const ROOT = resolve(import.meta.dirname, "..");
const SUPPRESSIONS = join(ROOT, "eslint-suppressions.json");
const ROOTS = ["src", "test", "bench", "scripts", "bin", "demo"];
const INLINE = /^[ \t]*(?:\/\/|\/\*|\*)[ \t]*(?:eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck)/;
const SELF = relative(ROOT, import.meta.path);

/** Every suppression key in the file. */
export function suppressions(entries: Record<string, unknown>): string[] {
  return Object.keys(entries).sort();
}

/** Files under src that carry an inline disable or a TypeScript escape. */
export function inlineSuppressions(files: readonly { path: string; source: string }[]): string[] {
  return files.filter((file) => INLINE.test(file.source)).map((file) => file.path);
}

function sourceFiles(dir: string): { path: string; source: string }[] {
  const found: { path: string; source: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...sourceFiles(path));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".ts")) {
      found.push({ path: relative(ROOT, path), source: readFileSync(path, "utf8") });
    }
  }
  return found;
}

describe("the suppression scanner", () => {
  test("counts every suppression entry", () => {
    expect(suppressions({ "src/a.ts": {}, "test/b.ts": {}, "src/c.ts": {} })).toEqual([
      "src/a.ts",
      "src/c.ts",
      "test/b.ts",
    ]);
    expect(suppressions({})).toEqual([]);
  });

  test("finds inline disables and TypeScript escapes", () => {
    const files = [
      { path: "src/clean.ts", source: "export const a = 1;" },
      { path: "src/disable.ts", source: "// eslint-disable-next-line no-console\nconsole.log(1);" },
      { path: "src/ignored.ts", source: "// @ts-ignore\nconst a = 1;" },
      { path: "src/expected.ts", source: "// @ts-expect-error\nconst a = 1;" },
    ];
    expect(inlineSuppressions(files)).toEqual(["src/disable.ts", "src/ignored.ts", "src/expected.ts"]);
  });
});

describe("the real tree", () => {
  test("the tree has no bulk suppression and no inline escape", () => {
    const entries: unknown = JSON.parse(readFileSync(SUPPRESSIONS, "utf8"));
    const entriesRecord = asRecord(entries);
    if (!entriesRecord) throw new Error("suppressions file is not an object");
    expect(suppressions(entriesRecord)).toEqual([]);
    const files = ROOTS.flatMap((root) => {
      const path = join(ROOT, root);
      return existsSync(path) ? sourceFiles(path) : [];
    }).filter((file) => file.path !== SELF);
    expect(inlineSuppressions(files)).toEqual([]);
  });
});

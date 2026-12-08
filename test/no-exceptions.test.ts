import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isRecord } from "#src/shared/core.ts";

/**
 * The no-exceptions gate. An exception is a way to make a failing gate pass
 * without fixing the code: a baseline key, a suppression, an inline disable, a
 * TypeScript escape, a soft proof, a continue-on-error step or a warn-only
 * rule. The real tree must carry none of them, and every detector must catch
 * its fixture. Because this file is part of `bun test`, an exception fails the
 * build.
 */

const ROOT = resolve(import.meta.dirname, "..");
const SOURCE_ROOTS = ["src", "test", "bench", "scripts", "bin", "demo"];
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const ESLINT_CONFIG = /(?:^|\/)eslint\.config\.(?:mjs|cjs|js|ts)$/;
const BASELINES = new Set([
  "naming-baseline.json",
  "structure-baseline.json",
  "tsconfig.strict-baseline.json",
]);
const SUPPRESSIONS = "eslint-suppressions.json";
const SOFT_PROOFS = new Set(["structure-cohesion.json"]);
const CONFIG_FILES = ["package.json", "tools/typecheck/eslint.config.mjs"];

const ESLINT_DISABLE = /^\s*(?:\/\/|\/\*|\*)\s*eslint-disable/;
const TS_ESCAPE = /^\s*(?:\/\/|\/\*|\*)\s*@ts-(?:ignore|expect-error|nocheck)/;
const CONTINUE_ON_ERROR = /^\s*continue-on-error\s*:\s*true\b/m;
const MAX_WARNINGS = /--max-warnings(?:=|\s+)(-?\d+)/g;

export type ExceptionKind =
  | "baseline-key"
  | "eslint-suppression"
  | "inline-disable"
  | "ts-ignore"
  | "soft-proof"
  | "continue-on-error"
  | "warn-only";

export interface TreeFile {
  readonly path: string;
  readonly source: string;
}

export interface Finding {
  readonly kind: ExceptionKind;
  readonly path: string;
}

function keysOf(source: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(source);
    if (!isRecord(parsed)) return null;
    const keys = parsed["keys"];
    if (!Array.isArray(keys)) return null;
    return keys.filter((key): key is string => typeof key === "string");
  } catch {
    return null;
  }
}

function nonEmptyObject(source: string): boolean {
  try {
    const parsed: unknown = JSON.parse(source);
    return isRecord(parsed) && Object.keys(parsed).length > 0;
  } catch {
    return source.trim().length > 0;
  }
}

/** An ESLint run that does not turn warnings into a failure. */
function warnOnly(path: string, source: string): boolean {
  if (ESLINT_CONFIG.test(path) && /["']warn["']/.test(source)) return true;
  if (path !== "package.json" && !WORKFLOW.test(path)) return false;
  for (const line of source.split("\n")) {
    // A command, not a dependency entry such as `"eslint": "^10"`.
    if (!/\beslint\b[\s/]/.test(line)) continue;
    if (!/--max-warnings(?:=|\s+)0\b/.test(line)) return true;
    for (const match of line.matchAll(MAX_WARNINGS)) {
      if (match[1] !== "0") return true;
    }
  }
  return false;
}

export function scanTree(files: readonly TreeFile[]): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (BASELINES.has(file.path)) {
      const keys = keysOf(file.source);
      if (keys === null || keys.length > 0) findings.push({ kind: "baseline-key", path: file.path });
    }
    if (file.path === SUPPRESSIONS && nonEmptyObject(file.source)) {
      findings.push({ kind: "eslint-suppression", path: file.path });
    }
    if ((SOFT_PROOFS.has(file.path) || file.path.endsWith(".cohesion.json")) && nonEmptyObject(file.source)) {
      findings.push({ kind: "soft-proof", path: file.path });
    }
    if (WORKFLOW.test(file.path) && CONTINUE_ON_ERROR.test(file.source)) {
      findings.push({ kind: "continue-on-error", path: file.path });
    }
    if (warnOnly(file.path, file.source)) findings.push({ kind: "warn-only", path: file.path });
    for (const line of file.source.split("\n")) {
      if (ESLINT_DISABLE.test(line)) findings.push({ kind: "inline-disable", path: file.path });
      else if (TS_ESCAPE.test(line)) findings.push({ kind: "ts-ignore", path: file.path });
    }
  }
  return findings;
}

function walk(dir: string): TreeFile[] {
  if (!existsSync(dir)) return [];
  const found: TreeFile[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".conductor" || entry.name === ".git") continue;
      found.push(...walk(path));
      continue;
    }
    if (!entry.isFile() || !/\.(?:ts|tsx|mjs|cjs|js)$/.test(entry.name)) continue;
    found.push({ path: relative(ROOT, path), source: readFileSync(path, "utf8") });
  }
  return found;
}

function realTree(): TreeFile[] {
  const files = SOURCE_ROOTS.flatMap((root) => walk(join(ROOT, root)));
  for (const path of [...BASELINES, SUPPRESSIONS, ...SOFT_PROOFS, ...CONFIG_FILES]) {
    const full = join(ROOT, path);
    if (existsSync(full)) files.push({ path, source: readFileSync(full, "utf8") });
  }
  const workflows = join(ROOT, ".github", "workflows");
  if (existsSync(workflows)) {
    for (const entry of readdirSync(workflows, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.ya?ml$/.test(entry.name)) continue;
      const path = join(workflows, entry.name);
      files.push({ path: relative(ROOT, path), source: readFileSync(path, "utf8") });
    }
  }
  return files;
}

const CLEAN: TreeFile = { path: "src/clean.ts", source: "export const clean = 1;" };

describe("the no-exceptions scanner", () => {
  test("a clean tree has no findings", () => {
    expect(scanTree([CLEAN])).toEqual([]);
  });

  test("empty baselines and suppressions are not exceptions", () => {
    const tree = [
      CLEAN,
      { path: "naming-baseline.json", source: '{"keys":[]}' },
      { path: SUPPRESSIONS, source: "{}" },
      { path: "structure-cohesion.json", source: "{}" },
    ];
    expect(scanTree(tree)).toEqual([]);
  });

  test("a baseline key fails", () => {
    const findings = scanTree([CLEAN, { path: "structure-baseline.json", source: '{"keys":["src/a.ts"]}' }]);
    expect(findings.map((finding) => finding.kind)).toContain("baseline-key");
  });

  test("an ESLint suppression fails", () => {
    const findings = scanTree([CLEAN, { path: SUPPRESSIONS, source: '{"src/a.ts":{}}' }]);
    expect(findings.map((finding) => finding.kind)).toContain("eslint-suppression");
  });

  test("an inline disable fails", () => {
    const findings = scanTree([CLEAN, { path: "src/a.ts", source: "// eslint-disable-next-line no-console" }]);
    expect(findings.map((finding) => finding.kind)).toContain("inline-disable");
  });

  test("a TypeScript escape fails", () => {
    const findings = scanTree([CLEAN, { path: "src/a.ts", source: "// @ts-ignore" }]);
    expect(findings.map((finding) => finding.kind)).toContain("ts-ignore");
  });

  test("a soft proof fails", () => {
    const findings = scanTree([
      CLEAN,
      { path: "structure-cohesion.json", source: '{"src/a.ts":{"proof":true}}' },
    ]);
    expect(findings.map((finding) => finding.kind)).toContain("soft-proof");
  });

  test("continue-on-error fails", () => {
    const findings = scanTree([
      CLEAN,
      { path: ".github/workflows/ci.yml", source: "jobs:\n  gate:\n    continue-on-error: true" },
    ]);
    expect(findings.map((finding) => finding.kind)).toContain("continue-on-error");
  });

  test("an ESLint run without --max-warnings=0 fails", () => {
    const findings = scanTree([CLEAN, { path: "package.json", source: '{"scripts":{"lint":"eslint src"}}' }]);
    expect(findings.map((finding) => finding.kind)).toContain("warn-only");
  });

  test("a warn severity fails", () => {
    const findings = scanTree([
      CLEAN,
      { path: "tools/typecheck/eslint.config.mjs", source: 'export default { rules: { "no-console": "warn" } };' },
    ]);
    expect(findings.map((finding) => finding.kind)).toContain("warn-only");
  });

  test("a directive inside a string is not a directive", () => {
    const findings = scanTree([
      CLEAN,
      { path: "test/fixture.ts", source: 'const text = "// eslint-disable-next-line";' },
    ]);
    expect(findings).toEqual([]);
  });
});

describe("the real tree", () => {
  test("carries no exception of any kind", () => {
    expect(scanTree(realTree())).toEqual([]);
  });
});

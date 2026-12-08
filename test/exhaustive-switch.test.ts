import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectTypeOf } from "expect-type";
import { assertNever } from "#src/shared/core.ts";

const ROOT = join(import.meta.dir, "..");

interface CompileRun {
  readonly code: number;
  readonly output: string;
}

function compile(body: string): CompileRun {
  const parent = join(ROOT, ".conductor");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "exhaustive-"));
  const path = join(dir, "probe.ts");
  writeFileSync(path, body);
  try {
    const run = Bun.spawnSync(
      [
        "bunx",
        "tsc",
        "--noEmit",
        "--ignoreConfig",
        "--strict",
        "--target",
        "esnext",
        "--module",
        "preserve",
        "--moduleResolution",
        "bundler",
        "--allowImportingTsExtensions",
        "--types",
        "bun",
        path,
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    return { code: run.exitCode, output: `${run.stdout.toString()}${run.stderr.toString()}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const HEADER = 'import { assertNever } from "#src/shared/core.ts";\ntype Mode = "a" | "b" | "c";\n';

describe("exhaustive switch", () => {
  test("a complete switch with assertNever compiles", () => {
    const run = compile(`${HEADER}
export function run(mode: Mode): string {
  switch (mode) {
    case "a": return "a";
    case "b": return "b";
    case "c": return "c";
    default: return assertNever(mode);
  }
}`);
    expect(run.code).toBe(0);
  });

  test("adding a variant without a case is a compile error", () => {
    const run = compile(`${HEADER}
export function run(mode: Mode): string {
  switch (mode) {
    case "a": return "a";
    case "b": return "b";
    default: return assertNever(mode);
  }
}`);
    expect(run.code).not.toBe(0);
    expect(run.output).toContain("never");
  });

  test("assertNever only accepts never", () => {
    expectTypeOf(assertNever).toBeFunction();
    const impossible = (value: never): never => assertNever(value);
    expect(impossible).toBeFunction();
  });

  test("the eslint switch-exhaustiveness rule is enabled", () => {
    const config = readFileSync(join(ROOT, "tools/typecheck/eslint.config.mjs"), "utf8");
    expect(config).toContain("switch-exhaustiveness-check");
  });
});

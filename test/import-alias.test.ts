import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConductorError, hashString } from "#src/shared/core.ts";

const ROOT = join(import.meta.dir, "..");

interface CompileRun {
  readonly code: number;
  readonly output: string;
}

function compileProbe(path: string): CompileRun {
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
  return {
    code: run.exitCode,
    output: `${run.stdout.toString()}${run.stderr.toString()}`,
  };
}

function probe(body: string): { readonly dir: string; readonly path: string } {
  const parent = join(ROOT, ".conductor");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "import-alias-"));
  const path = join(dir, "probe.ts");
  writeFileSync(path, body);
  return { dir, path };
}

describe("import alias", () => {
  test("the module executes through #src", () => {
    const digest = hashString("alias");
    expect(digest).toHaveLength(16);
    expect(hashString("alias")).toBe(digest);
    expect(() => {
      throw new ConductorError("invalid_input", "probe");
    }).toThrow("probe");
  });

  test("typescript resolves #src with the explicit extension", () => {
    const written = probe(
      'import { hashString } from "#src/shared/core.ts";\nexport const probe = hashString("alias");\n',
    );
    try {
      const run = compileProbe(written.path);
      expect(run.code).toBe(0);
    } finally {
      rmSync(written.dir, { recursive: true, force: true });
    }
  });

  test("typescript rejects a bare #src import without an extension", () => {
    const written = probe(
      'import { hashString } from "#src/shared/core";\nexport const probe = hashString("alias");\n',
    );
    try {
      const run = compileProbe(written.path);
      expect(run.code).not.toBe(0);
      expect(run.output).toContain("Cannot find module '#src/shared/core'");
    } finally {
      rmSync(written.dir, { recursive: true, force: true });
    }
  });

  test("a bare #src import is rejected or resolves to the same module", async () => {
    // Bun 1.4 resolves an extensionless alias through the package imports map;
    // older runtimes reject it. Either way the alias must name the real module.
    const bareSpecifier = `#src/shared/${"core"}`;
    const outcome: { ok: true; module: unknown } | { ok: false; message: string } = await import(bareSpecifier).then(
      (module: unknown) => ({ ok: true as const, module }),
      (error: unknown) => ({ ok: false as const, message: String(error) }),
    );
    if (outcome.ok) {
      const explicit = await import("#src/shared/core.ts");
      expect(outcome.module).toBe(explicit);
    } else {
      expect(outcome.message).toContain("#src/shared/core");
    }
  });

  test("the only alias is the package #src mapping", () => {
    const manifest: unknown = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(manifest).toMatchObject({ imports: { "#src/*": "./src/*" } });
    const compiler = readFileSync(join(ROOT, "tsconfig.json"), "utf8");
    expect(compiler).not.toContain('"paths"');
  });
});

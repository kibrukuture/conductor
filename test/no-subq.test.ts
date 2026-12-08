import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configuredModel } from "#src/app/configured-model.ts";

const LITERAL = /subq/i;

interface Hit {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

function walk(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(path));
    else if (entry.isFile() && /\.(ts|tsx|json|md)$/.test(entry.name)) found.push(path);
  }
  return found;
}

/** Every SubQ mention under the given roots, with its line. */
function scan(root: string, roots: readonly string[]): Hit[] {
  const hits: Hit[] = [];
  for (const dir of roots) {
    for (const file of walk(join(root, dir))) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((text, index) => {
          if (LITERAL.test(text)) hits.push({ file, line: index + 1, text: text.trim() });
        });
    }
  }
  return hits;
}

describe("no SubQ defaults", () => {
  test("the benchmark and demo scripts name no SubQ model", () => {
    expect(scan(process.cwd(), ["bench", "demo"])).toEqual([]);
  });

  test("the MCP tool example no longer suggests a SubQ model", () => {
    const tools = readFileSync(join(process.cwd(), "src", "app", "mcp", "tools.ts"), "utf8");
    expect(tools).not.toMatch(/subq\/subq/);
  });

  test("the scanner catches a literal in a fixture", () => {
    const root = mkdtempSync(join(tmpdir(), "no-subq-"));
    mkdirSync(join(root, "bench"), { recursive: true });
    writeFileSync(join(root, "bench", "probe.ts"), 'const model = "subq/subq-savant-latest";\n');
    const hits = scan(root, ["bench"]);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.text).toContain("subq");
    writeFileSync(join(root, "bench", "probe.ts"), 'const model = configuredModel("execute");\n');
    expect(scan(root, ["bench"])).toEqual([]);
  });
});

describe("the model comes from the configured role", () => {
  test("configuredModel reads the role from the project config", () => {
    const path = join(mkdtempSync(join(tmpdir(), "configured-model-")), "conductor.json");
    writeFileSync(
      path,
      JSON.stringify({
        models: { roles: { plan: [], execute: ["opencode-go/deepseek-v4.1-flash#high"], review: [] } },
      }),
    );
    expect(configuredModel("execute", path)).toBe("opencode-go/deepseek-v4.1-flash#high");
  });

  test("an empty role is a clear error, not a silent default", () => {
    const path = join(mkdtempSync(join(tmpdir(), "configured-model-empty-")), "conductor.json");
    writeFileSync(path, JSON.stringify({ models: { roles: { plan: [], execute: [], review: [] } } }));
    expect(() => configuredModel("execute", path)).toThrow(/no model configured for role execute/);
  });
});

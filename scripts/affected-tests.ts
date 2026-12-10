import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { defaultTestFiles } from "#scripts/default-suite.ts";
import { runProcessTree } from "#scripts/suite-tree.ts";

const ALIASES: Record<string, string> = { "#src": "src", "#test": "test", "#scripts": "scripts", "#bench": "bench" };
const IMPORT_RE = /(?:from\s+"([^"]+)"|import\s+"([^"]+)"|import\("([^"]+)"\))/g;

function resolveSpecifier(root: string, from: string, spec: string): string | null {
  let base: string | null = null;
  if (spec.startsWith("#")) {
    const slash = spec.indexOf("/");
    const dir = slash === -1 ? undefined : ALIASES[spec.slice(0, slash)];
    if (!dir) return null;
    base = resolve(root, dir, spec.slice(slash + 1));
  } else if (spec.startsWith(".")) {
    base = resolve(dirname(join(root, from)), spec);
  }
  if (!base) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return relative(root, candidate);
  }
  return null;
}

function importsOf(root: string, file: string): string[] {
  const text = readFileSync(join(root, file), "utf8");
  const out: string[] = [];
  for (const match of text.matchAll(IMPORT_RE)) {
    const spec = match[1] ?? match[2] ?? match[3];
    if (!spec) continue;
    const target = resolveSpecifier(root, file, spec);
    if (target) out.push(target);
  }
  return out;
}

function isFixture(file: string): boolean {
  return file.startsWith("test/") && !file.endsWith(".test.ts");
}

function isTest(file: string): boolean {
  return file.startsWith("test/") && file.endsWith(".test.ts");
}

/** A re-export barrel is an index, not a dependency edge for impact. */
function isAggregator(file: string): boolean {
  const base = file.split("/").pop() ?? file;
  return (
    base === "index.ts" ||
    base === "types.ts" ||
    base === "store.ts" ||
    base === "read-model.ts" ||
    base === "domain.ts" ||
    base === "runtime.ts" ||
    base === "service.ts" ||
    base.endsWith("-repository.ts")
  );
}

function reachable(root: string, start: string): Set<string> {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    const file = stack.pop();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    for (const next of importsOf(root, file)) {
      // A shared fixture is a harness, not the test's subject: a source change
      // must not reach every test through it. A changed fixture is handled
      // separately by the tests that import it.
      if (isFixture(next) || isAggregator(next)) continue;
      stack.push(next);
    }
  }
  return seen;
}

export interface AffectedInput {
  readonly root: string;
  readonly changed: readonly string[];
}

export function affectedTests(input: AffectedInput): string[] {
  const changed = [...new Set(input.changed.map((file) => file.replace(/^\.\//, "")))].sort();
  const changedSet = new Set(changed);
  const changedFixtures = changed.filter(isFixture);
  // The step gate is the fast pass. Heavy files stay in the scheduled job,
  // except a heavy test that is itself changed, which must run where it lives.
  const changedHeavy = changed.filter(isTest);
  const candidates = [...new Set([...defaultTestFiles(input.root), ...changedHeavy])].sort();
  const selected: string[] = [];
  for (const test of candidates) {
    if (changedSet.has(test)) {
      selected.push(test);
      continue;
    }
    const direct = importsOf(input.root, test);
    if (direct.some((file) => changedFixtures.includes(file))) {
      selected.push(test);
      continue;
    }
    if ([...reachable(input.root, test)].some((file) => changedSet.has(file))) selected.push(test);
  }
  return selected.sort();
}

export function describeAffected(changed: readonly string[], selected: readonly string[]): string {
  if (selected.length === 0) return `no affected tests for: ${changed.join(", ") || "no changes"}`;
  return selected.join("\n");
}

function gitChanged(root: string, base: string): string[] {
  const run = Bun.spawnSync(["git", "-C", root, "diff", "--name-only", `${base}...HEAD`], {
    stdout: "pipe",
    stderr: "ignore",
  });
  if (run.exitCode !== 0) return [];
  return run.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".ts"));
}

async function main(argv: readonly string[]): Promise<number> {
  const root = process.cwd();
  let base = "origin/master";
  const changed: string[] = [];
  let run = false;
  let json = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--base") base = argv[++index] ?? base;
    else if (arg === "--changed") {
      const value = argv[++index] ?? "";
      changed.push(...value.split(",").map((entry) => entry.trim()).filter(Boolean));
    } else if (arg === "--run") run = true;
    else if (arg === "--json") json = true;
  }
  const files = changed.length > 0 ? changed : gitChanged(root, base);
  const selected = affectedTests({ root, changed: files });
  if (json) {
    console.log(JSON.stringify({ changed: files, selected }));
  } else {
    console.log(describeAffected(files, selected));
  }
  if (!run || selected.length === 0) return 0;
  const outcome = await runProcessTree({
    args: ["bun", "test", ...selected],
    cwd: root,
    label: "affected tests",
    limitMs: 10 * 60_000,
    env: { CONDUCTOR_BROWSER_PROOF: "0" },
  });
  return outcome.hasTimedOut ? 1 : outcome.code;
}

if (import.meta.main) process.exit(await main(Bun.argv.slice(2)));

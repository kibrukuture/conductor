import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

type Mode = "report" | "error";

type DependencyViolation = {
  rule: string;
  from: string;
  to: string;
};

type StructureReport = {
  generatedAt: string;
  mode: Mode;
  files: { path: string; lines: number; overSoft: boolean; overBudget: boolean }[];
  folders: { path: string; files: number; overBudget: boolean; depth: number }[];
  dependencyViolations: DependencyViolation[];
  dependencyError: string | null;
};

const SOFT_FILE_LINES = 300;
const HARD_FILE_LINES = 600;
const SOFT_FOLDER_FILES = 15;
const SOFT_DEPTH = 4;
const BASELINE = "structure-baseline.json";
const COHESION = "structure-cohesion.json";
const ROOT = process.cwd();

function parseMode(argv: string[]): Mode {
  const flag = argv.find((arg) => arg.startsWith("--mode="));
  return flag === "--mode=error" ? "error" : "report";
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".conductor") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

function lineCount(path: string): number {
  return readFileSync(path, "utf8").split("\n").length;
}

function collectFiles(): StructureReport["files"] {
  return walk(join(ROOT, "src"))
    .filter((path) => /\.(ts|tsx)$/.test(path))
    .map((path) => {
      const lines = lineCount(path);
      return {
        path: relative(ROOT, path),
        lines,
        overSoft: lines > SOFT_FILE_LINES,
        overBudget: lines > HARD_FILE_LINES,
      };
    });
}

function collectFolders(): StructureReport["folders"] {
  const counts = new Map<string, number>();
  for (const file of collectFiles()) {
    const dir = file.path.split("/").slice(0, -1).join("/");
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  return [...counts.entries()].map(([path, files]) => ({
    path,
    files,
    overBudget: files > SOFT_FOLDER_FILES,
    depth: path.split("/").length - 1,
  }));
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

const IMPORT_RE = /(?:from\s+"([^"]+)"|import\s+"([^"]+)"|import\("([^"]+)"\))/g;

/** Package subpath roots. The import gate keeps specifiers inside these. */
const ALIAS_ROOTS: Record<string, string> = {
  "#src": "src",
  "#test": "test",
  "#bench": "bench",
  "#scripts": "scripts",
};

export function resolveImport(from: string, spec: string): string | null {
  let base: string | null = null;
  if (spec.startsWith("#")) {
    const slash = spec.indexOf("/");
    const dir = slash === -1 ? null : ALIAS_ROOTS[spec.slice(0, slash)];
    if (!dir) return null;
    base = resolve(ROOT, dir, spec.slice(slash + 1));
  } else if (spec.startsWith(".")) {
    base = resolve(join(ROOT, from), "..", spec);
  }
  if (!base) return null;
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return relative(ROOT, candidate);
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/**
 * Reads the import graph directly instead of shelling out. dependency-cruiser
 * refuses to transpile TypeScript 7.0.x, cruised zero modules and reported no
 * violations, so the old check was vacuous.
 */
export interface DependencyReport {
  readonly violations: DependencyViolation[];
  readonly error: string | null;
  readonly edgeCount: number;
}

export function scanDependencies(files: { path: string }[]): DependencyReport {
  const edges: { from: string; to: string }[] = [];
  for (const file of files) {
    const text = readFileSync(join(ROOT, file.path), "utf8");
    for (const match of text.matchAll(IMPORT_RE)) {
      const spec = match[1] ?? match[2] ?? match[3];
      if (!spec) continue;
      const to = resolveImport(file.path, spec);
      if (to) edges.push({ from: file.path, to });
    }
  }
  if (files.length === 0) return { violations: [], error: "dependency scan found no modules", edgeCount: 0 };

  const violations: DependencyViolation[] = [];
  for (const { from, to } of edges) {
    const cap = /^src\/capabilities\/([^/]+)\//.exec(from);
    const capName = cap?.[1];
    if (capName && from.includes(`/capabilities/${capName}/domain/`)) {
      if (!to.startsWith(`src/capabilities/${capName}/domain/`)) {
        violations.push({ rule: "domain-imports-nothing", from, to });
      }
    }
    if (capName && from.includes(`/capabilities/${capName}/application/`)) {
      if (to.startsWith(`src/capabilities/${capName}/adapters/`)) {
        violations.push({ rule: "application-does-not-import-adapters", from, to });
      }
    }
    if (capName) {
      const target = /^src\/capabilities\/([^/]+)\//.exec(to);
      if (target && target[1] !== capName && !to.endsWith("/index.ts")) {
        violations.push({ rule: "no-cross-capability-internals", from, to });
      }
    }
    if (from.startsWith("src/") && (to.startsWith("test/") || to.endsWith(".test.ts"))) {
      violations.push({ rule: "production-does-not-import-tests", from, to });
    }
  }

  const adjacency = new Map<string, string[]>();
  for (const { from, to } of edges) {
    const next = adjacency.get(from) ?? [];
    next.push(to);
    adjacency.set(from, next);
  }
  const state = new Map<string, number>();
  const stack: string[] = [];
  const dfs = (node: string): void => {
    state.set(node, 1);
    stack.push(node);
    for (const next of adjacency.get(node) ?? []) {
      const status = state.get(next) ?? 0;
      if (status === 0) dfs(next);
      else if (status === 1) {
        const start = stack.indexOf(next);
        violations.push({ rule: "no-circular", from: next, to: stack.slice(start + 1).join(" -> ") });
      }
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const node of adjacency.keys()) if ((state.get(node) ?? 0) === 0) dfs(node);

  violations.sort((a, b) => `${a.rule}:${a.from}->${a.to}`.localeCompare(`${b.rule}:${b.from}->${b.to}`));
  return { violations, error: null, edgeCount: edges.length };
}

function buildReport(mode: Mode): StructureReport {
  const files = collectFiles();
  const deps = scanDependencies(files);
  return {
    generatedAt: new Date().toISOString(),
    mode,
    files,
    folders: collectFolders(),
    dependencyViolations: deps.violations,
    dependencyError: deps.error,
  };
}

function violationKeys(report: StructureReport): string[] {
  const keys: string[] = [];
  for (const file of report.files) if (file.overBudget) keys.push(`file:${file.path}`);
  for (const folder of report.folders) {
    if (folder.overBudget) keys.push(`folder:${folder.path}`);
    if (folder.depth > SOFT_DEPTH) keys.push(`depth:${folder.path}`);
  }
  for (const dep of report.dependencyViolations) keys.push(`dep:${dep.rule}:${dep.from}->${dep.to}`);
  if (report.dependencyError) keys.push(`dep-error:${report.dependencyError}`);
  return [...new Set(keys)].sort();
}

type CohesionEntry = { lines: number; sha256: string; proof: string };

function digest(path: string): string {
  return new Bun.CryptoHasher("sha256").update(readFileSync(join(ROOT, path))).digest("hex");
}

function readCohesion(): Record<string, CohesionEntry> {
  try {
    const raw = JSON.parse(readFileSync(join(ROOT, COHESION), "utf8")) as unknown;
    const body = record(raw);
    const files = body ? record(body.files) : null;
    if (!files) return {};
    const out: Record<string, CohesionEntry> = {};
    for (const [path, value] of Object.entries(files)) {
      const entry = record(value);
      if (!entry) continue;
      if (typeof entry.lines !== "number" || typeof entry.sha256 !== "string" || typeof entry.proof !== "string") {
        continue;
      }
      out[path] = { lines: entry.lines, sha256: entry.sha256, proof: entry.proof };
    }
    return out;
  } catch {
    return {};
  }
}

function readBaseline(): string[] | null {
  try {
    const raw = JSON.parse(readFileSync(join(ROOT, BASELINE), "utf8")) as unknown;
    const body = record(raw);
    const keys = body?.keys;
    return Array.isArray(keys) && keys.every((key) => typeof key === "string") ? (keys as string[]) : null;
  } catch {
    return null;
  }
}

function summarize(report: StructureReport): string {
  const overFiles = report.files.filter((file) => file.overBudget).length;
  const softFiles = report.files.filter((file) => file.overSoft && !file.overBudget).length;
  const overFolders = report.folders.filter((folder) => folder.overBudget).length;
  const tooDeep = report.folders.filter((folder) => folder.depth > SOFT_DEPTH).length;
  return [
    `files over ${HARD_FILE_LINES} lines: ${overFiles}`,
    `files between ${SOFT_FILE_LINES} and ${HARD_FILE_LINES} lines needing a cohesion proof: ${softFiles}`,
    `folders over ${SOFT_FOLDER_FILES} files: ${overFolders}`,
    `folders deeper than ${SOFT_DEPTH}: ${tooDeep}`,
    `dependency violations: ${report.dependencyViolations.length}`,
    report.dependencyError ? `dependency tool error: ${report.dependencyError}` : null,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

/** Every capability must expose exactly one public entry. */
function missingCapabilityEntries(): string[] {
  const dir = join(ROOT, "src", "capabilities");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => !existsSync(join(dir, name, "index.ts")));
}

function main(): number {
  const mode = parseMode(Bun.argv);
  const missingEntries = missingCapabilityEntries();
  if (missingEntries.length > 0) {
    console.error(`capabilities without a public entry: ${missingEntries.join(", ")}`);
    return 1;
  }
  const report = buildReport(mode);
  const keys = violationKeys(report);

  if (mode === "report") {
    writeFileSync(join(ROOT, BASELINE), `${JSON.stringify({ generatedAt: report.generatedAt, keys }, null, 2)}\n`);
    console.log(summarize(report));
    console.log(`baseline written to ${BASELINE} with ${keys.length} keys`);
    return 0;
  }

  const baseline = readBaseline();
  if (!baseline) {
    console.error(`no baseline at ${BASELINE}; run lint:structure:report first`);
    return 1;
  }
  const before = new Set(baseline);
  const added = keys.filter((key) => !before.has(key));
  console.log(summarize(report));
  if (added.length > 0) {
    console.error(`new structure violations: ${added.length}`);
    for (const key of added) console.error(`  ${key}`);
    return 1;
  }
  // A file between the soft and hard limit stays only with a recorded cohesion
  // proof, and any edit reopens that decision.
  const cohesion = readCohesion();
  const unproven = report.files.filter((file) => file.overSoft && !file.overBudget).filter((file) => {
    const entry = cohesion[file.path];
    return !entry || entry.lines !== file.lines || entry.sha256 !== digest(file.path);
  });
  if (unproven.length > 0) {
    console.error(`soft size breaches without a current cohesion proof: ${unproven.length}`);
    for (const file of unproven) console.error(`  ${file.path} (${file.lines} lines)`);
    return 1;
  }
  console.log("structure gate: no new violations");
  return 0;
}

if (import.meta.main) process.exit(main());

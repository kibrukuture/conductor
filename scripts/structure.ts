import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

type Mode = "report" | "error";

type DependencyViolation = {
  rule: string;
  from: string;
  to: string;
};

type StructureReport = {
  generatedAt: string;
  mode: Mode;
  files: { path: string; lines: number; overBudget: boolean }[];
  folders: { path: string; files: number; overBudget: boolean; depth: number }[];
  dependencyViolations: DependencyViolation[];
  dependencyError: string | null;
};

const SOFT_FILE_LINES = 300;
const SOFT_FOLDER_FILES = 15;
const SOFT_DEPTH = 4;
const BASELINE = ".conductor/structure-baseline.json";
const ROOT = process.cwd();
const CONFIG = ".dependency-cruiser.cjs";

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

function depthOf(path: string): number {
  const rel = relative(join(ROOT, "src"), path);
  return rel.split("/").length - 1;
}

function collectFiles(): StructureReport["files"] {
  return walk(join(ROOT, "src"))
    .filter((path) => /\.(ts|tsx)$/.test(path))
    .map((path) => {
      const lines = lineCount(path);
      return { path: relative(ROOT, path), lines, overBudget: lines > SOFT_FILE_LINES };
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

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseDependencyViolations(stdout: string): DependencyViolation[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  const body = record(parsed);
  const summary = body ? record(body.summary) : null;
  const raw = summary?.violations;
  if (!Array.isArray(raw)) return [];
  const out: DependencyViolation[] = [];
  for (const item of raw) {
    const v = record(item);
    const rule = v ? record(v.rule) : null;
    const from = v ? record(v.from) : null;
    const to = v ? record(v.to) : null;
    const name = rule ? text(rule.name) : null;
    const fromPath = from ? text(from.path) : null;
    const toPath = to ? text(to.path) : null;
    if (name && fromPath && toPath) out.push({ rule: name, from: fromPath, to: toPath });
  }
  return out;
}

function runDependencyCruiser(): { violations: DependencyViolation[]; error: string | null } {
  const bin = join(ROOT, "node_modules", ".bin", "depcruise");
  const result = Bun.spawnSync([bin, "src", "--config", CONFIG, "--output-type", "json"], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new TextDecoder().decode(result.stdout);
  const stderr = new TextDecoder().decode(result.stderr).trim();
  if (!stdout.trim()) {
    return { violations: [], error: stderr || `depcruise exited ${result.exitCode}` };
  }
  const violations = parseDependencyViolations(stdout);
  return { violations, error: result.exitCode === 0 ? null : stderr || null };
}

function buildReport(mode: Mode): StructureReport {
  const deps = runDependencyCruiser();
  return {
    generatedAt: new Date().toISOString(),
    mode,
    files: collectFiles(),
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
  const overFolders = report.folders.filter((folder) => folder.overBudget).length;
  const tooDeep = report.folders.filter((folder) => folder.depth > SOFT_DEPTH).length;
  return [
    `files over ${SOFT_FILE_LINES} lines: ${overFiles}`,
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
  console.log("structure gate: no new violations");
  return 0;
}

process.exit(main());

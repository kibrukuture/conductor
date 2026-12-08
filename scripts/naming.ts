import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  checkCoChange,
  checkFileCohesion,
  checkFolderCohesion,
  checkShallowFile,
  collectDataHeads,
  type Commit,
  folderPrefixOf,
  lintSource,
} from "#scripts/naming-rules.ts";

const ROOT = process.cwd();
const BASELINE = "naming-baseline.json";

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".conductor") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly rule: string;
  readonly message: string;
}

function key(violation: Violation): string {
  return `${violation.file}|${violation.rule}|${violation.name}`;
}

/** Source commits from the recent history, for the co-change check. */
function readCommits(limit = 300): Commit[] {
  const result = Bun.spawnSync(["git", "-C", ROOT, "log", `-n`, String(limit), "--name-only", "--pretty=format:__COMMIT__"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  if (result.exitCode !== 0) return [];
  const commits: Commit[] = [];
  let files: string[] = [];
  const flush = () => {
    if (files.length > 0) commits.push({ files });
    files = [];
  };
  for (const line of result.stdout.toString().split("\n")) {
    if (line.trim() === "__COMMIT__") {
      flush();
      continue;
    }
    if (line.startsWith("src/") && line.endsWith(".ts")) files.push(line);
  }
  flush();
  return commits;
}

function readBaseline(): string[] | null {
  try {
    const parsed = JSON.parse(readFileSync(resolve(ROOT, BASELINE), "utf8")) as { keys?: unknown };
    if (!Array.isArray(parsed.keys) || !parsed.keys.every((entry) => typeof entry === "string")) return null;
    return parsed.keys as string[];
  } catch {
    return null;
  }
}

function readVocabulary(): Set<string> {
  try {
    const parsed = JSON.parse(readFileSync(resolve(ROOT, "naming-vocabulary.json"), "utf8")) as { heads?: unknown };
    if (Array.isArray(parsed.heads) && parsed.heads.every((head) => typeof head === "string")) {
      return new Set(parsed.heads);
    }
  } catch {
    // no vocabulary yet
  }
  return new Set();
}

function main(): number {
  const write = Bun.argv.includes("--write-baseline");
  const writeVocabulary = Bun.argv.includes("--write-vocabulary");
  const files = walk(resolve(ROOT, "src"));
  const violations: Violation[] = [];
  const sources: { file: string; source: string; lines: number }[] = [];
  const vocabulary = readVocabulary();
  for (const file of files) {
    const rel = relative(ROOT, file);
    const source = readFileSync(file, "utf8");
    const lines = source.split("\n").length;
    sources.push({ file: rel, source, lines });
    violations.push(...lintSource(source, { file: rel, vocabulary }));
    const fileCohesion = checkFileCohesion(source, rel);
    if (fileCohesion) violations.push(fileCohesion);
    const shallow = checkShallowFile(source, rel, lines);
    if (shallow) violations.push(shallow);
  }
  violations.push(...checkFolderCohesion(sources));
  if (writeVocabulary) {
    const heads = [...new Set(sources.flatMap(({ source }) => collectDataHeads(source)))].sort();
    writeFileSync(resolve(ROOT, "naming-vocabulary.json"), `${JSON.stringify({ heads }, null, 2)}\n`);
    console.log(`naming vocabulary written with ${heads.length} heads`);
  }
  const commits = readCommits();
  for (const { file, lines } of sources) {
    const violation = checkCoChange(file, lines, commits, folderPrefixOf(file));
    if (violation) violations.push(violation);
  }
  const keys = [...new Set(violations.map(key))].sort();
  const counts = new Map<string, number>();
  for (const violation of violations) counts.set(violation.rule, (counts.get(violation.rule) ?? 0) + 1);
  const summary = [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rule, count]) => `  ${rule}: ${count}`)
    .join("\n");

  if (write) {
    writeFileSync(resolve(ROOT, BASELINE), `${JSON.stringify({ keys }, null, 2)}\n`);
    console.log(`naming baseline written with ${keys.length} keys`);
    console.log(summary);
    return 0;
  }

  const baseline = readBaseline();
  if (!baseline) {
    console.error(`no baseline at ${BASELINE}; run: bun run lint:naming --write-baseline`);
    return 1;
  }
  const known = new Set(baseline);
  const added = keys.filter((entry) => !known.has(entry));
  console.log(`naming violations: ${keys.length} (${violations.length} sites)`);
  if (summary) console.log(summary);
  if (added.length > 0) {
    console.error(`new naming violations: ${added.length}`);
    for (const entry of added) {
      const violation = violations.find((candidate) => key(candidate) === entry);
      console.error(`  ${entry}`);
      if (violation) console.error(`    ${violation.message}`);
    }
    return 1;
  }
  console.log("naming gate: no new violations");
  return 0;
}

process.exit(main());

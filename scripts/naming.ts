import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { asRecord, stringList } from "#src/shared/core.ts";
import { join, relative, resolve } from "node:path";
import {
  checkCoChangeRegression,
  checkFileCohesion,
  checkFolderCohesion,
  checkShallowFile,
  type Commit,
  coChangeShare,
  collectDataHeads,
  folderPrefixOf,
  lintSource,
  recordedShare,
} from "#scripts/naming-rules.ts";

const ROOT = process.cwd();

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
  readonly share?: number;
  readonly line: number;
  readonly name: string;
  readonly rule: string;
  readonly message: string;
}

function key(violation: Violation): string {
  return `${violation.file}|${violation.rule}|${violation.name}`;
}

function gitText(args: readonly string[]): string | null {
  const result = Bun.spawnSync(["git", "-C", ROOT, ...args], { stdout: "pipe", stderr: "ignore" });
  return result.exitCode === 0 ? result.stdout.toString().trim() : null;
}

/**
 * The whole source history for a ref. A fixed recent window made the same
 * commit report different drift locally and in CI, because the window slid with
 * each merge checkout. Full history is the same in every clone.
 */
function readCommits(ref: string): Commit[] {
  const result = Bun.spawnSync(
    ["git", "-C", ROOT, "log", ref, "--name-only", "--pretty=format:__COMMIT__"],
    { stdout: "pipe", stderr: "ignore" },
  );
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

/** The commit the change started from, so a pre-existing drift is not charged to it. */
function baseRef(): string | null {
  const mergeBase = gitText(["merge-base", "HEAD", "origin/master"]);
  if (mergeBase) return mergeBase;
  return gitText(["rev-parse", "--verify", "origin/master"]) ?? gitText(["rev-parse", "--verify", "master"]);
}

function existsAt(ref: string, file: string): boolean {
  return Bun.spawnSync(["git", "-C", ROOT, "cat-file", "-e", `${ref}:${file}`], {
    stdout: "ignore",
    stderr: "ignore",
  }).exitCode === 0;
}

function readVocabulary(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolve(ROOT, "naming-vocabulary.json"), "utf8"));
    const parsedRecord = asRecord(parsed);
    const heads = parsedRecord ? stringList(parsedRecord["heads"]) : null;
    if (heads) return new Set(heads);
  } catch {
    // no vocabulary yet
  }
  return new Set();
}

function main(): number {
  const writeVocabulary = Bun.argv.includes("--write-vocabulary");
  const files = walk(resolve(ROOT, "src"));
  const violations: Violation[] = [];
  const sources: { file: string; source: string }[] = [];
  const vocabulary = readVocabulary();
  for (const file of files) {
    const rel = relative(ROOT, file);
    const source = readFileSync(file, "utf8");
    sources.push({ file: rel, source });
    violations.push(...lintSource(source, { file: rel, vocabulary }));
    const fileCohesion = checkFileCohesion(source, rel);
    if (fileCohesion) violations.push(fileCohesion);
    const shallow = checkShallowFile(source, rel);
    if (shallow) violations.push(shallow);
  }
  violations.push(...checkFolderCohesion(sources));
  if (writeVocabulary) {
    const heads = [...new Set(sources.flatMap(({ source }) => collectDataHeads(source)))].sort();
    writeFileSync(resolve(ROOT, "naming-vocabulary.json"), `${JSON.stringify({ heads }, null, 2)}\n`);
    console.log(`naming vocabulary written with ${heads.length} heads`);
  }

  // A capability folder is a concept, so its files must change with it. The
  // layers (shared, app, engine, runtime, agent, telemetry) are cross-cutting by
  // design and are bounded by the one-concept rule instead. The gate judges the
  // change, not the file: a drift that already existed at the base is not this
  // change's debt, and no line count is ever a criterion.
  const base = baseRef();
  const headCommits = readCommits("HEAD");
  const baseCommits = base ? readCommits(base) : [];
  for (const { file } of sources) {
    if (!file.startsWith("src/capabilities/")) continue;
    const head = coChangeShare(file, headCommits, folderPrefixOf(file));
    const baseShare =
      base && existsAt(base, file) ? recordedShare(coChangeShare(file, baseCommits, folderPrefixOf(file))) : null;
    const violation = checkCoChangeRegression({
      file,
      headShare: head.share,
      headCommits: head.commits,
      baseShare,
    });
    if (violation) violations.push(violation);
  }

  const keys = [...new Set(violations.map(key))].sort();
  const counts = new Map<string, number>();
  for (const violation of violations) counts.set(violation.rule, (counts.get(violation.rule) ?? 0) + 1);
  const summary = [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rule, count]) => `  ${rule}: ${count}`)
    .join("\n");
  console.log(`naming violations: ${keys.length} (${violations.length} sites)`);
  if (summary) console.log(summary);
  if (keys.length > 0) {
    for (const entry of keys) {
      const violation = violations.find((candidate) => key(candidate) === entry);
      console.error(`  ${entry}`);
      if (violation) console.error(`    ${violation.message}`);
    }
    return 1;
  }
  console.log("naming gate: clean");
  return 0;
}

process.exit(main());

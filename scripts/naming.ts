import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { asRecord, stringList } from "#src/shared/core.ts";
import { join, relative, resolve } from "node:path";
import {
  checkFileCohesion,
  checkFolderCohesion,
  checkShallowFile,
  collectDataHeads,
  lintSource,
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
  readonly line: number;
  readonly name: string;
  readonly rule: string;
  readonly message: string;
}

function key(violation: Violation): string {
  return `${violation.file}|${violation.rule}|${violation.name}`;
}

function readVocabulary(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolve(ROOT, "naming-vocabulary.json"), "utf8"));
    const parsedRecord = asRecord(parsed);
    const heads = parsedRecord ? stringList(parsedRecord["heads"]) : null;
    return new Set(heads ?? []);
  } catch {
    return new Set();
  }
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

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "@babel/parser";
import * as t from "@babel/types";

const ROOTS: readonly string[] = ["src", "test", "bench", "scripts", "bin", "demo"];
const RULES: readonly AssertionRule[] = ["as-cast", "type-assertion", "non-null", "any"];
const BASELINE = "assertion-baseline.json";

export type AssertionRule = "as-cast" | "type-assertion" | "non-null" | "any";

export interface AssertionReport {
  readonly file: string;
  readonly rule: AssertionRule;
  readonly line: number;
}

export interface AssertionBaseline {
  readonly generatedAt: string;
  readonly counts: Record<string, Partial<Record<AssertionRule, number>>>;
}

function isConstAssertion(node: t.TSAsExpression): boolean {
  return t.isTSTypeReference(node.typeAnnotation) && t.isIdentifier(node.typeAnnotation.typeName, { name: "const" });
}

function walk(dir: string, base: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".conductor") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(path, base));
    else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) found.push(relative(base, path));
  }
  return found;
}

/** Every assertion node in one file, with the rule it violates. */
export function scanSource(source: string, file: string): AssertionReport[] {
  const ast = parse(source, { sourceType: "module", plugins: ["typescript"], errorRecovery: true });
  const report: AssertionReport[] = [];
  t.traverseFast(ast, (node) => {
    const line = node.loc?.start.line ?? 1;
    if (t.isTSAsExpression(node)) {
      // as const is a literal-type annotation, not a type escape hatch.
      if (!isConstAssertion(node)) report.push({ file, rule: "as-cast", line });
      return;
    }
    if (t.isTSTypeAssertion(node)) {
      report.push({ file, rule: "type-assertion", line });
      return;
    }
    if (t.isTSNonNullExpression(node)) {
      report.push({ file, rule: "non-null", line });
      return;
    }
    if (t.isTSAnyKeyword(node)) {
      report.push({ file, rule: "any", line });
    }
  });
  return report;
}

export function scanTree(root: string): AssertionReport[] {
  const report: AssertionReport[] = [];
  for (const rootDir of ROOTS) {
    for (const file of walk(join(root, rootDir), root)) {
      report.push(...scanSource(readFileSync(join(root, file), "utf8"), file));
    }
  }
  return report;
}

export function countByFile(report: readonly AssertionReport[]): Record<string, Partial<Record<AssertionRule, number>>> {
  const counts: Record<string, Partial<Record<AssertionRule, number>>> = {};
  for (const entry of report) {
    const fileCounts = counts[entry.file] ?? {};
    fileCounts[entry.rule] = (fileCounts[entry.rule] ?? 0) + 1;
    counts[entry.file] = fileCounts;
  }
  return counts;
}

export interface RatchetResult {
  readonly increased: AssertionReport[];
  readonly shrank: { file: string; rule: AssertionRule; from: number; to: number }[];
  readonly addedFiles: string[];
}

/** Any count above the baseline is a failure; a lower count is progress. */
export function ratchet(
  baseline: Record<string, Partial<Record<AssertionRule, number>>>,
  current: Record<string, Partial<Record<AssertionRule, number>>>,
  report: readonly AssertionReport[],
): RatchetResult {
  const increased: AssertionReport[] = [];
  const shrank: { file: string; rule: AssertionRule; from: number; to: number }[] = [];
  const addedFiles: string[] = [];
  for (const [file, counts] of Object.entries(current)) {
    const was = baseline[file];
    if (!was) {
      addedFiles.push(file);
      for (const entry of report) if (entry.file === file) increased.push(entry);
      continue;
    }
    for (const rule of RULES) {
      const count = counts[rule] ?? 0;
      const before = was[rule] ?? 0;
      if (count > before) {
        for (const entry of report) if (entry.file === file && entry.rule === rule) increased.push(entry);
      } else if (count < before) {
        shrank.push({ file, rule, from: before, to: count });
      }
    }
  }
  return { increased, shrank, addedFiles };
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
}

function loadBaseline(root: string): AssertionBaseline | null {
  const path = join(root, BASELINE);
  if (!existsSync(path)) return null;
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(parsed)) return null;
  const generatedAt = parsed["generatedAt"];
  const rawCounts = parsed["counts"];
  if (typeof generatedAt !== "string" || !isRecord(rawCounts)) return null;
  const counts: Record<string, Partial<Record<AssertionRule, number>>> = {};
  for (const [file, value] of Object.entries(rawCounts)) {
    if (!isRecord(value)) return null;
    const fileCounts: Partial<Record<AssertionRule, number>> = {};
    for (const rule of RULES) {
      const count = value[rule];
      if (typeof count === "number") fileCounts[rule] = count;
    }
    counts[file] = fileCounts;
  }
  return { generatedAt, counts };
}

function printReport(increased: readonly AssertionReport[], addedFiles: readonly string[]): void {
  for (const entry of increased) console.log(`${entry.file}:${entry.line} ${entry.rule}`);
  for (const file of addedFiles) console.log(`${file} has no assertion baseline`);
}

function main(): number {
  const root = process.cwd();
  const report = scanTree(root);
  const counts = countByFile(report);
  const baseline = loadBaseline(root);
  const update = Bun.argv.includes("--update");

  if (!baseline) {
    if (!update) {
      console.error(`no ${BASELINE}; run lint:assertions:seed first`);
      return 1;
    }
    const next: AssertionBaseline = { generatedAt: new Date().toISOString(), counts };
    writeFileSync(join(root, BASELINE), `${JSON.stringify(next, null, 2)}\n`);
    console.log(`assertions seeded: ${report.length} sites in ${Object.keys(counts).length} files`);
    return 0;
  }

  const result = ratchet(baseline.counts, counts, report);
  printReport(result.increased, result.addedFiles);
  if (result.increased.length > 0 || result.addedFiles.length > 0) {
    console.error(
      `assertion gate: ${result.increased.length} new site(s); the ratchet only shrinks (${result.shrank.length} improvements not yet recorded)`,
    );
    return 1;
  }
  if (update) {
    const next: AssertionBaseline = { generatedAt: new Date().toISOString(), counts };
    writeFileSync(join(root, BASELINE), `${JSON.stringify(next, null, 2)}\n`);
    console.log(`assertion baseline updated: ${report.length} sites, ${result.shrank.length} improvements`);
    return 0;
  }
  console.log(`assertion gate: ${report.length} sites, no new assertions`);
  if (result.shrank.length > 0) {
    console.log(`assertion gate: ${result.shrank.length} counts below baseline; run lint:assertions:update to record them`);
  }
  return 0;
}

if (import.meta.main) process.exit(main());

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "@babel/parser";
import * as t from "@babel/types";

/**
 * The assertion gate is absolute: no `as` (except `as const`), no angle-bracket
 * assertion, no `any`, and no non-null `!` anywhere in the tree. There is no
 * baseline and no ratchet, so a single new site fails the gate.
 */

const ROOTS: readonly string[] = ["src", "test", "bench", "scripts", "bin", "demo"];

export type AssertionRule = "as-cast" | "type-assertion" | "non-null" | "any";

export interface AssertionReport {
  readonly file: string;
  readonly rule: AssertionRule;
  readonly line: number;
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

/** The gate's verdict: every reported site is a failure, with no allowance. */
export function evaluateAssertions(report: readonly AssertionReport[]): { clean: boolean; sites: AssertionReport[] } {
  return { clean: report.length === 0, sites: [...report] };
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

function main(): number {
  const report = scanTree(process.cwd());
  for (const entry of report) console.log(`${entry.file}:${entry.line} ${entry.rule}`);
  const verdict = evaluateAssertions(report);
  if (!verdict.clean) {
    console.error(
      `assertion gate: ${verdict.sites.length} site(s); use no as (except as const), no any and no non-null`,
    );
    return 1;
  }
  console.log("assertion gate: clean");
  return 0;
}

if (import.meta.main) process.exit(main());

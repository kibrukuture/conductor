import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { scanSyntax } from "#src/capabilities/enforcement/index.ts";

/**
 * The assertion gate is absolute: no `as` (except `as const`), no angle-bracket
 * assertion, no `any`, no non-null `!` and no TypeScript suppression comment
 * anywhere in the tree. There is no baseline and no ratchet, so a single new
 * site fails the gate. The rules themselves are the Conductor check's syntax
 * rules; this script only keeps Conductor's own gate output stable.
 */

const ROOTS: readonly string[] = ["src", "test", "bench", "scripts", "bin", "demo"];

export type AssertionRule = "as-cast" | "type-assertion" | "non-null" | "any" | "ts-directive";

export interface AssertionReport {
  readonly file: string;
  readonly rule: AssertionRule;
  readonly line: number;
}

const RULE_NAMES: Readonly<Record<string, AssertionRule>> = {
  "CTS-AS": "as-cast",
  "CTS-ANGLE": "type-assertion",
  "CTS-NONNULL": "non-null",
  "CTS-ANY": "any",
  "CTS-TS-DIRECTIVE": "ts-directive",
};

/** Every assertion site in one file, with the rule it violates. */
export function scanSource(source: string, file: string): AssertionReport[] {
  const report: AssertionReport[] = [];
  for (const diagnostic of scanSyntax(source, file)) {
    const rule = RULE_NAMES[diagnostic.ruleId];
    if (rule) report.push({ file, rule, line: diagnostic.line });
  }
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

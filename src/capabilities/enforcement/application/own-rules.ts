import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SourceFile } from "typescript/ast";
import { z } from "zod";
import {
  type CodePattern,
  parseExample,
  placesOf,
  readCodePattern,
} from "#src/capabilities/enforcement/application/code-pattern.ts";
import type { Compiler } from "#src/capabilities/enforcement/application/compiler.ts";
import { CHECK_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";
import { messageOf, parseJson } from "#src/shared/core.ts";

/**
 * Rules a project learned from its own bugs. They can only add: there is no word
 * in this file for switching a rule of Conductor's off. Each one brings the code
 * it has to catch and the code it has to leave alone, and one that does not do
 * both is itself a finding.
 */
export const OWN_RULES_FILE = "conductor.rules.json";

const ownRuleSchema = z.strictObject({
  id: z.string().regex(/^OWN-[A-Z0-9]+(?:-[A-Z0-9]+)*$/, "an id looks like OWN-NO-LOCAL-TIME"),
  /** What goes wrong when somebody writes this. */
  message: z.string().min(10),
  /** What to write instead. */
  fix: z.string().min(10),
  patterns: z.array(z.string().min(1)).min(1),
  /** Where it holds, such as `src/**`. Everywhere when it is missing. */
  files: z.string().exactOptional(),
  bad: z.array(z.string().min(1)).min(1),
  good: z.array(z.string().min(1)).min(1),
});
export type OwnRule = z.infer<typeof ownRuleSchema>;
const ownRulesSchema = z.strictObject({ rules: z.array(ownRuleSchema) });

export interface OwnRules {
  readonly rules: readonly OwnRule[];
  /** Why the file cannot be used as it is. */
  readonly problems: readonly string[];
}

function patternsOf(
  compiler: Compiler,
  rule: OwnRule,
): { readonly patterns: CodePattern[]; readonly problems: string[] } {
  const patterns: CodePattern[] = [];
  const problems: string[] = [];
  for (const text of rule.patterns) {
    const pattern = readCodePattern(compiler, text);
    if ("problem" in pattern) problems.push(pattern.problem);
    else patterns.push(pattern);
  }
  return { patterns, problems };
}

/** What the rule promises and does not do. Empty when it proves itself. */
export function ownRuleProblems(compiler: Compiler, rule: OwnRule): string[] {
  const { patterns, problems } = patternsOf(compiler, rule);
  if (problems.length > 0) return problems;
  const isCaught = (example: string) =>
    patterns.some((pattern) => placesOf(pattern, parseExample(compiler, example)).length > 0);
  return [
    ...rule.bad.filter((example) => !isCaught(example)).map((example) => `it misses its own bad example: ${example}`),
    ...rule.good.filter(isCaught).map((example) => `it refuses its own good example: ${example}`),
  ];
}

export function readOwnRules(root: string, compiler: Compiler): OwnRules {
  const path = join(root, OWN_RULES_FILE);
  if (!existsSync(path)) return { rules: [], problems: [] };
  try {
    const parsed = ownRulesSchema.safeParse(parseJson(readFileSync(path, "utf8")));
    if (!parsed.success) {
      return { rules: [], problems: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`) };
    }
    const { rules } = parsed.data;
    return {
      rules,
      problems: rules.flatMap((rule) => ownRuleProblems(compiler, rule).map((text) => `${rule.id}: ${text}`)),
    };
  } catch (error) {
    return { rules: [], problems: [messageOf(error)] };
  }
}

/** Where the rule is broken in these files. */
export function findOwnRule(
  compiler: Compiler,
  rule: OwnRule,
  sources: ReadonlyMap<string, SourceFile>,
): CheckDiagnostic[] {
  const glob = rule.files === undefined ? null : new Bun.Glob(rule.files);
  const { patterns } = patternsOf(compiler, rule);
  return [...sources].flatMap(([file, source]) => {
    if (glob && !glob.match(file)) return [];
    return patterns.flatMap((pattern) =>
      placesOf(pattern, source).map((node): CheckDiagnostic => {
        const position = source.getLineAndCharacterOfPosition(node.getStart(source));
        return {
          ruleId: rule.id,
          file,
          line: position.line + 1,
          column: position.character + 1,
          message: rule.message,
          fixRecipe: rule.fix,
        };
      }),
    );
  });
}

/** Everything the project's own rules find, and every rule that does not hold what it promises. */
export function applyOwnRules(
  compiler: Compiler,
  own: OwnRules,
  sources: ReadonlyMap<string, SourceFile>,
): CheckDiagnostic[] {
  const { id, message, fixRecipe } = CHECK_RULES.brokenOwnRule;
  return [
    ...own.problems.map((problem) => ({
      ruleId: id,
      file: OWN_RULES_FILE,
      line: 1,
      column: 1,
      message: `${message}: ${problem}`,
      fixRecipe,
    })),
    ...own.rules.flatMap((rule) => findOwnRule(compiler, rule, sources)),
  ];
}

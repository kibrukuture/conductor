import type { AcceptanceCriterion } from "#src/agent/verify.ts";

/** File paths the step's own command criteria name, such as its test files. */
export function acceptancePaths(criteria: readonly AcceptanceCriterion[]): string[] {
  const paths = new Set<string>();
  for (const criterion of criteria) {
    if (criterion.kind !== "command") continue;
    for (const match of criterion.command.matchAll(/[\w./-]+\.test\.(?:ts|tsx|js|jsx)/g)) paths.add(match[0]);
  }
  return [...paths];
}

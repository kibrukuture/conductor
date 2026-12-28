import { REJECTED_KINDS } from "#src/capabilities/enforcement/application/allowed-syntax.ts";
import { PROJECT_RULES } from "#src/capabilities/enforcement/domain/project-rules.ts";
import { CHECK_RULES, SOURCE_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";

/**
 * What an agent is told before it writes code. It is generated from the rules
 * the check applies, so the text and the check can never say different things.
 */
export function renderCodeRules(): string {
  return [
    "Conductor judges the code of this project with its own rules. No project file, comment or setting switches one off, and code that only hides a finding is found as well.",
    'Imports inside a package are written `#src/...` with the file\'s full name. Programs run with Bun, and tests are `test/name.test.ts` files using `test` and `expect` from "bun:test". `conduct fix` writes the settings, the import paths and the layout.',
    "A test that was there stays there, unless what it tests is gone. When the project should behave differently now, change what the test expects.",
    ...[...Object.values(SOURCE_RULES), ...Object.values(PROJECT_RULES)].map(
      (rule) => `- ${rule.id}: ${rule.message}. ${rule.fixRecipe}`,
    ),
    `- ${CHECK_RULES.unsupportedFile.id}: ${CHECK_RULES.unsupportedFile.message}. ${CHECK_RULES.unsupportedFile.fixRecipe}`,
    "",
    "Syntax that is not part of Conductor TS, and what to write instead:",
    ...[...REJECTED_KINDS.values()].map((entry) => `- ${entry.label}: ${entry.fixRecipe}`),
  ].join("\n");
}

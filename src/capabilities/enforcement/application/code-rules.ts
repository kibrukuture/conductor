import { REJECTED_SYNTAX } from "#src/capabilities/enforcement/application/allowed-syntax.ts";
import { SOURCE_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";

/**
 * What an agent is told before it writes code. It is generated from the rules
 * the check applies, so the text and the check can never say different things.
 */
export function renderCodeRules(): string {
  return [
    "Conductor checks every commit with its own rules. Code that breaks one is sent back; no project file, comment or setting changes that.",
    ...Object.values(SOURCE_RULES).map((rule) => `- ${rule.id}: ${rule.message}. ${rule.fixRecipe}`),
    "",
    "Syntax that is not part of Conductor TS, and what to write instead:",
    ...[...REJECTED_SYNTAX.values()].map((entry) => `- ${entry.label}: ${entry.fixRecipe}`),
  ].join("\n");
}

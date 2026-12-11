/**
 * Files whose change can alter what a proof means, so an earlier step is
 * re-checked against today's gate. This is deliberately short: it holds the
 * gate implementations, their thresholds and the schema, not derived evidence.
 * File size is computed from the file itself, so it has no proof or baseline.
 */
export const PROTECTED_GATE_FILES = [
  ".github/workflows/ci.yml",
  "conductor.json",
  "eslint-suppressions.json",
  "package.json",
  "scripts/assertions.ts",
  "scripts/cohesion.ts",
  "scripts/ci-workflow.ts",
  "scripts/imports.ts",
  "scripts/naming-rules.ts",
  "scripts/naming.ts",
  "scripts/schemas.ts",
  "scripts/structure.ts",
  "scripts/typecheck-strict.ts",
  "src/capabilities/enforcement/application/run-check.ts",
  "src/capabilities/enforcement/application/syntax-scan.ts",
  "src/capabilities/enforcement/application/target-tree.ts",
  "src/capabilities/enforcement/application/type-check.ts",
  "src/capabilities/enforcement/domain/rule-catalog.ts",
  "src/capabilities/enforcement/domain/verdict.ts",
  "tools/typecheck/eslint.config.ts",
  "src/shared/db.ts",
  "src/shared/truth-migrations.ts",
  "structure-baseline.json",
  "tsconfig.json",
  "tsconfig.strict-baseline.json",
  "tsconfig.strict.json",
  "naming-baseline.json",
  "naming-vocabulary.json",
] as const;

const GATE_SET: ReadonlySet<string> = new Set(PROTECTED_GATE_FILES);

export function isGateFile(path: string): boolean {
  return GATE_SET.has(path);
}

export type ProtectedGateFile = (typeof PROTECTED_GATE_FILES)[number];

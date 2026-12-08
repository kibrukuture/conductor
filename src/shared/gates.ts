/**
 * Files whose change can alter what a proof means, so an earlier step is
 * re-checked against today's gate. This is deliberately short: it holds the
 * gate implementations, their thresholds and the schema, not derived evidence.
 * `structure-cohesion.json` is absent on purpose; it is proof metadata that is
 * validated against the file it describes and cannot weaken a check.
 */
export const PROTECTED_GATE_FILES = [
  ".github/workflows/ci.yml",
  "conductor.json",
  "eslint-suppressions.json",
  "package.json",
  "scripts/assertions.ts",
  "scripts/ci-workflow.ts",
  "scripts/imports.ts",
  "scripts/naming-rules.ts",
  "scripts/naming.ts",
  "scripts/schemas.ts",
  "scripts/structure.ts",
  "scripts/typecheck-strict.ts",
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

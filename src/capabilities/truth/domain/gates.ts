/**
 * Files whose change can alter what a proof means, so an earlier step is
 * re-checked against today's gate. This is deliberately short: it holds the
 * gate implementations, their thresholds and the schema, not derived evidence.
 * `structure-cohesion.json` is absent on purpose; it is proof metadata that is
 * validated against the file it describes and cannot weaken a check.
 */
export const PROTECTED_GATE_FILES = [
  "conductor.json",
  "src/shared/db.ts",
  "src/shared/truth-migrations.ts",
  "tsconfig.json",
  "tsconfig.strict.json",
  "eslint-suppressions.json",
  "structure-baseline.json",
  "naming-baseline.json",
  "naming-vocabulary.json",
] as const;

export type ProtectedGateFile = (typeof PROTECTED_GATE_FILES)[number];

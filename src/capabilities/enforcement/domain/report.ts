import type { CheckDiagnostic, CheckVerdict } from "#src/capabilities/enforcement/domain/verdict.ts";

/** One finding as one line plus its fix, the shape every reader of a verdict gets. */
export function formatDiagnostic(diagnostic: CheckDiagnostic): string {
  return `${diagnostic.file}:${diagnostic.line}:${diagnostic.column} ${diagnostic.ruleId} ${diagnostic.message}\n  fix: ${diagnostic.fixRecipe}`;
}

/** The one-line headline of a verdict. */
export function summarizeVerdict(verdict: CheckVerdict): string {
  const count = verdict.diagnostics.length;
  const findings = count === 1 ? "1 finding" : `${count} findings`;
  return `conductor check ${verdict.state}: ${findings} (${verdict.checkerVersion}, tree ${verdict.treeHash ?? "none"})`;
}

/** The headline then every finding, as fed back to an agent and shown to a person. */
export function formatVerdict(verdict: CheckVerdict): string {
  return [summarizeVerdict(verdict), ...verdict.diagnostics.map(formatDiagnostic)].join("\n");
}

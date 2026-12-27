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

/** `1,290 files in 3 apps; not checked: 12 Python files`. Empty when nothing could be looked at. */
export function describeScope(verdict: CheckVerdict): string {
  if (!verdict.scope) return "";
  const { apps, notChecked } = verdict.scope;
  const fileCount = apps.reduce((sum, app) => sum + app.fileCount, 0);
  const appTexts = apps.map((app) => `${app.folder} (${app.kind}, ${app.fileCount})`);
  const looked = `Looked at ${fileCount} TypeScript files in ${apps.length} ${apps.length === 1 ? "app" : "apps"}: ${appTexts.join(", ")}.`;
  if (notChecked.length === 0) return looked;
  const others = notChecked.map((entry) => `${entry.fileCount} ${entry.language}`).join(", ");
  return `${looked}\nNot checked, because Conductor has no rules for them: ${others}.`;
}

/** The headline then every finding, as fed back to an agent and shown to a person. */
export function formatVerdict(verdict: CheckVerdict): string {
  return [summarizeVerdict(verdict), describeScope(verdict), ...verdict.diagnostics.map(formatDiagnostic)]
    .filter(Boolean)
    .join("\n");
}

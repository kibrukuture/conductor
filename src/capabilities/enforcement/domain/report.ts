import { type CodePair, RIGHT_CODE } from "#src/capabilities/enforcement/domain/right-code.ts";
import type { CheckDiagnostic, CheckVerdict } from "#src/capabilities/enforcement/domain/verdict.ts";

/** How often the same mistake is shown with its place; the last ones are only counted. */
const SHOWN_PLACES = 30;

/** Where it is, what is wrong there, and the line itself with a mark under the spot. */
function placeText({ file, line, column, ruleId, message, code }: CheckDiagnostic): string {
  const place = `${file}:${line}:${column} ${ruleId} ${message}`;
  if (code === undefined) return place;
  const margin = `  ${line} | `;
  const indent = code.length - code.trimStart().length;
  const mark = column - 1 >= indent ? `\n${" ".repeat(margin.length + column - 1 - indent)}^` : "";
  return `${place}\n${margin}${code.trimStart()}${mark}`;
}

function exampleText({ wrong, right }: CodePair): string {
  const indented = (text: string) => text.replaceAll("\n", "\n            ");
  return `\n  not this: ${indented(wrong)}\n  but this: ${indented(right)}`;
}

/** Every finding with its place. The same mistake stands together, and what to do about it is said once. */
export function formatFindings(diagnostics: readonly CheckDiagnostic[]): string {
  const groups = Map.groupBy(diagnostics, ({ ruleId, fixRecipe }) => `${ruleId} ${fixRecipe}`);
  return [...groups.values()]
    .map((group) => {
      const [first] = group;
      if (!first) return "";
      const pair = RIGHT_CODE[first.ruleId];
      const restCount = group.length - SHOWN_PLACES;
      const rest = restCount > 0 ? [`and ${restCount} more of the same`] : [];
      const places = [...group.slice(0, SHOWN_PLACES).map(placeText), ...rest];
      return `${places.join("\n")}\n  fix: ${first.fixRecipe}${pair ? exampleText(pair) : ""}`;
    })
    .join("\n\n");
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

/** Says which file to mend first, when other findings hang on it. */
export function describeFirstFix({ firstFix }: Pick<CheckVerdict, "firstFix">): string {
  if (!firstFix) return "";
  return `Begin with ${firstFix.file}:${firstFix.line}. ${firstFix.findingCount} other type errors are in files that use it, and may go away with it.`;
}

/** The headline then every finding, as fed back to an agent and shown to a person. */
export function formatVerdict(verdict: CheckVerdict): string {
  return [
    summarizeVerdict(verdict),
    describeScope(verdict),
    describeFirstFix(verdict),
    formatFindings(verdict.diagnostics),
  ]
    .filter(Boolean)
    .join("\n");
}

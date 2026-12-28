import { OWN_RULES_FILE } from "#src/capabilities/enforcement/application/own-rules.ts";
import { CHECK_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";
import { asRecord, parseJson, unknownList } from "#src/shared/core.ts";
import { gitText } from "#src/shared/git.ts";

/** The file through which GitHub starts Conductor. */
export const WORKFLOW_FILE = ".github/workflows/conductor.yml";

/** Every rule the project taught Conductor, by its id, as it is written down at this commit. */
function ownRulesAt(root: string, commit: string): ReadonlyMap<string, string> {
  const text = gitText(root, ["show", `${commit}:${OWN_RULES_FILE}`]);
  const rules = text === null ? [] : unknownList(asRecord(parseJson(text))?.["rules"]);
  return new Map(rules.map((rule) => [String(asRecord(rule)?.["id"]), JSON.stringify(rule)]));
}

/**
 * A change may not loosen what judges it. GitHub judges with the files of the
 * default branch, so this one is judged as before; but once it is merged, the next
 * one would not be. The owner of the project can still merge it, on purpose.
 */
export function gateFindings(root: string, base: string, head: string): CheckDiagnostic[] {
  const { id, message, fixRecipe } = CHECK_RULES.gateChanged;
  const finding = (file: string, detail: string): CheckDiagnostic => {
    return { ruleId: id, file, line: 1, column: 1, message: `${message}: ${detail}`, fixRecipe };
  };
  const before = gitText(root, ["rev-parse", "--verify", "--quiet", `${base}:${WORKFLOW_FILE}`]);
  const after = gitText(root, ["rev-parse", "--verify", "--quiet", `${head}:${WORKFLOW_FILE}`]);
  const rulesAfter = ownRulesAt(root, head);
  const lostRules = [...ownRulesAt(root, base)].filter(([ruleId, rule]) => rulesAfter.get(ruleId) !== rule);
  return [
    ...(before !== null && before !== after ? [finding(WORKFLOW_FILE, "how GitHub starts Conductor")] : []),
    ...lostRules.map(([ruleId]) => finding(OWN_RULES_FILE, `the rule ${ruleId}`)),
  ];
}

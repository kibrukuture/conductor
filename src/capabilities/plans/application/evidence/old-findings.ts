import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  type CheckDiagnostic,
  type CheckVerdict,
  type ConductorCheck,
  formatVerdict,
  summarizeVerdict,
  type TestFailure,
} from "#src/capabilities/enforcement/index.ts";
import { audit } from "#src/engine/domain/audit.ts";
import { checkedRow } from "#src/shared/schema.ts";

/**
 * A project Conductor did not write starts with findings of its own. Work on it
 * answers for what it adds, never for what was there; what was there is cleaned
 * up by plans of its own. So the number only ever goes down.
 */
export type AddedFindings =
  | { readonly kind: "known"; readonly diagnostics: readonly CheckDiagnostic[] }
  /** The base could not be checked, so nobody can say what is new. */
  | { readonly kind: "unknown"; readonly summary: string; readonly output: string };

/** Line numbers are left out: code that only moved is not a new finding. */
function findingKey(diagnostic: CheckDiagnostic): string {
  return `${diagnostic.ruleId}\0${diagnostic.file}\0${diagnostic.message}`;
}

function countFindings(diagnostics: readonly CheckDiagnostic[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const diagnostic of diagnostics) {
    const key = findingKey(diagnostic);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function findingsBeyond(
  diagnostics: readonly CheckDiagnostic[],
  oldCounts: ReadonlyMap<string, number>,
): CheckDiagnostic[] {
  const leftCounts = new Map(oldCounts);
  return diagnostics.filter((diagnostic) => {
    const key = findingKey(diagnostic);
    const count = leftCounts.get(key) ?? 0;
    if (count > 0) leftCounts.set(key, count - 1);
    return count === 0;
  });
}

/**
 * What `verdict`, the check of `head`, found that `base` did not have, counting
 * repeats. Conductor writes the imports of a file an agent touched anew, and
 * then the compiler sees types it could not see before: what it finds there was
 * always there, so the base is also judged with Conductor's setup in place.
 */
export function findingsAdded(
  checkTarget: ConductorCheck,
  request: { readonly root: string; readonly base: string },
  verdict: CheckVerdict,
): AddedFindings {
  const baseVerdict = checkTarget(request.root, { ref: request.base });
  if (baseVerdict.state === "error") return unknownBase(baseVerdict);
  const oldCounts = countFindings(baseVerdict.diagnostics);
  const addedDiagnostics = findingsBeyond(verdict.diagnostics, oldCounts);
  if (addedDiagnostics.length === 0 || baseVerdict.diagnostics.length === 0) {
    return { kind: "known", diagnostics: addedDiagnostics };
  }
  const preparedVerdict = checkTarget(request.root, { ref: request.base, isPrepared: true });
  if (preparedVerdict.state === "error") return unknownBase(preparedVerdict);
  for (const [key, count] of countFindings(preparedVerdict.diagnostics)) {
    oldCounts.set(key, Math.max(count, oldCounts.get(key) ?? 0));
  }
  return { kind: "known", diagnostics: findingsBeyond(verdict.diagnostics, oldCounts) };
}

function unknownBase(verdict: CheckVerdict): AddedFindings {
  return { kind: "unknown", summary: summarizeVerdict(verdict), output: formatVerdict(verdict) };
}

/** Whether every failure of `headFailure` was already there in `baseFailure`. */
export function isOldTestFailure(headFailure: TestFailure, baseFailure: TestFailure | null): boolean {
  if (!baseFailure || headFailure.ruleId !== baseFailure.ruleId) return false;
  if (!headFailure.failedTests || !baseFailure.failedTests) return false;
  const oldNames = new Set(baseFailure.failedTests);
  return (
    headFailure.failedTests.every((name) => oldNames.has(name)) &&
    (headFailure.failCount ?? 0) <= (baseFailure.failCount ?? 0)
  );
}

const FINDINGS_ACTION = "project.findings_counted";
const leftFindingsSchema = z.object({ tree: z.string().nullable(), checker: z.string(), count: z.number() });
export type LeftFindings = z.infer<typeof leftFindingsSchema> & { readonly at: number };
const leftFindingsRowSchema = leftFindingsSchema.extend({ at: z.number() });

/** Remembers, in Conductor's own state, how much old code of the project is still to be cleaned. */
export function recordLeftFindings(
  db: Database,
  now: number,
  root: string,
  left: z.infer<typeof leftFindingsSchema>,
): void {
  audit(db, now, "system", FINDINGS_ACTION, "workspace", root, undefined, left);
}

/** The newest count, or null when the project was never looked at. */
export function readLeftFindings(db: Database, root: string): LeftFindings | null {
  return checkedRow(
    leftFindingsRowSchema,
    db
      .query(
        `SELECT at, json_extract(after_json, '$.tree') AS tree, json_extract(after_json, '$.checker') AS checker,
                json_extract(after_json, '$.count') AS count
         FROM audit_log WHERE action = ? AND entity_id = ? ORDER BY at DESC, rowid DESC LIMIT 1`,
      )
      .get(FINDINGS_ACTION, root),
  );
}

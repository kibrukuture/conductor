import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import { readEvidenceManifest } from "#src/capabilities/truth/index.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { parseJson } from "#src/shared/core.ts";

/** A record: true criterion is only satisfied by a matching cast in the bundle. */
export function recordedCastGap(
  step: StepRow,
  run: { readonly id: string; readonly evidence_path: string | null } | null,
  root: string,
): string | null {
  const recorded = parseJson<AcceptanceCriterion[]>(step.acceptance_json, []).filter(
    (criterion): criterion is Extract<AcceptanceCriterion, { kind: "command" }> =>
      criterion.kind === "command" && criterion.record === true,
  );
  if (recorded.length === 0) return null;
  const evidence = run?.evidence_path
    ? join(root, dirname(run.evidence_path))
    : join(root, ".conductor", "evidence", step.id, run?.id ?? "unbound");
  const manifestPath = join(evidence, "manifest.json");
  const sessions = existsSync(manifestPath) ? (readEvidenceManifest(manifestPath).terminal ?? []) : [];
  const missing = recorded.find((criterion) => !sessions.some((entry) => entry.command === criterion.command));
  return missing ? `recorded command has no cast in the evidence bundle: ${missing.command}` : null;
}

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import { dogfoodGap } from "#src/capabilities/plans/application/evidence/dogfood-evidence.ts";
import type { StepInput } from "#src/capabilities/plans/domain/plan.ts";
import { readEvidenceManifest } from "#src/capabilities/truth/index.ts";
import { auditRecordingBundle } from "#src/capabilities/visual/index.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { isRecord, parseJson } from "#src/shared/core.ts";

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
  const isMissing = recorded.find((criterion) => !sessions.some((entry) => entry.command === criterion.command));
  return isMissing ? `recorded command has no cast in the evidence bundle: ${isMissing.command}` : null;
}

export interface StepEvidenceGap {
  readonly action: "step.cast_missing" | "step.dogfood_missing" | "step.recording_missing";
  readonly reason: string;
}

/** The first evidence gap for a passed step: a claimed cast or dogfood record. */
export function stepEvidenceGap(
  step: StepRow,
  run: { readonly id: string; readonly evidence_path: string | null } | null,
  root: string,
): StepEvidenceGap | null {
  const recorded = recordedCastGap(step, run, root);
  if (recorded) return { action: "step.cast_missing", reason: recorded };
  const record = dogfoodGap(step, root);
  if (record) return { action: "step.dogfood_missing", reason: record };
  const recordingFailure = recordingGap(step, root);
  if (recordingFailure) return { action: "step.recording_missing", reason: recordingFailure };
  return null;
}

export const RECORDING_DIR = ".conductor/recordings";

const SESSION_PATTERN = /computer[- ]use|browser[- ]dogfood|desktop session|sandbox session|browser session/i;

interface ArtifactCriterion {
  kind: "artifact";
  path: string;
  mediaType?: string;
  minBytes?: number;
  mustChange?: boolean;
}

function isArtifact(candidate: unknown): candidate is ArtifactCriterion {
  return isRecord(candidate) && candidate["kind"] === "artifact";
}

export function recordingArtifactPath(key: string): string {
  const name = key.trim().replace(/[^a-zA-Z0-9._-]+/g, "-") || "step";
  return `${RECORDING_DIR}/${name}/recording.json`;
}

/** A step that opens a computer-use or browser session is on the hook. */
export function touchesRecordingSession(step: { title: string; description: string; acceptance?: unknown }): boolean {
  return SESSION_PATTERN.test(`${step.title} ${step.description} ${JSON.stringify(step.acceptance ?? [])}`);
}

/**
 * Adds the recording artifact to a triggered step. The artifact alone only
 * proves the file exists; `recordingGap` is the deep audit after acceptance.
 */
export function ensureRecordingEvidence(steps: readonly StepInput[], isEnabled: boolean): StepInput[] {
  if (!isEnabled) return steps.map((step) => ({ ...step }));
  return steps.map((step) => {
    if (!touchesRecordingSession(step)) return step;
    const artifacts = (step.acceptance ?? []).filter(isArtifact);
    if (artifacts.some((artifact) => artifact.path.startsWith(`${RECORDING_DIR}/`))) return step;
    return {
      ...step,
      acceptance: [
        ...(step.acceptance ?? []),
        {
          kind: "artifact" as const,
          path: recordingArtifactPath(step.key),
          mediaType: "application/json",
          minBytes: 64,
        },
      ],
    };
  });
}

/** The first reason the recording bundle is incomplete, or null. */
export function recordingGap(
  step: { key: string; title: string; description: string; acceptance_json: string },
  root: string,
): string | null {
  const acceptance = parseJson<unknown[]>(step.acceptance_json, []);
  const artifact = acceptance.filter(isArtifact).find((criterion) => criterion.path.startsWith(`${RECORDING_DIR}/`));
  if (!artifact) return null;
  const path = join(root, artifact.path);
  if (!existsSync(path)) return `recording bundle is missing: ${artifact.path}`;
  const errors = auditRecordingBundle(path);
  return errors.length > 0 ? errors.join("; ") : null;
}

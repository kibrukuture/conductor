import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import { dogfoodGap } from "#src/capabilities/plans/application/evidence/dogfood-evidence.ts";
import type { StepInput } from "#src/capabilities/plans/domain/plan.ts";
import { captureEvidence } from "#src/capabilities/truth/index.ts";
import { auditRecordingBundle } from "#src/capabilities/visual/index.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { isRecord, parseJson } from "#src/shared/core.ts";
import { resolveInside } from "#src/shared/fs.ts";

type CommandCriterion = Extract<AcceptanceCriterion, { kind: "command" }>;

function isRecorded(criterion: AcceptanceCriterion): criterion is CommandCriterion {
  return criterion.kind === "command" && criterion.record === true;
}

/**
 * Splits criteria into the commands Conductor records itself (`record: true`)
 * and the rest. A recorded command runs once, under the recorder, never also
 * as a plain check.
 */
export function splitRecorded(criteria: readonly AcceptanceCriterion[]): {
  readonly recordedCriteria: CommandCriterion[];
  readonly rest: AcceptanceCriterion[];
} {
  return {
    recordedCriteria: criteria.filter(isRecorded),
    rest: criteria.filter((criterion) => !isRecorded(criterion)),
  };
}

/**
 * The recorder's command list. A criterion's cwd is resolved inside the tree
 * being checked, exactly as a plain command check resolves it, so it can never
 * run in Conductor's own folder or escape the project.
 */
export function recordedCommandSpecs(
  criteria: readonly CommandCriterion[],
  root: string,
): { command: string; cwd: string; timeoutMs?: number; record: true }[] {
  return criteria.map((criterion) => ({
    command: criterion.command,
    cwd: criterion.cwd ? resolveInside(root, criterion.cwd) : root,
    ...(criterion.timeoutMs ? { timeoutMs: criterion.timeoutMs } : {}),
    record: true,
  }));
}

/** The first recorded command that did not exit as its criterion expects. */
export function recordedExitFailure(
  criteria: readonly CommandCriterion[],
  exitCodes: readonly (number | null)[],
): string | null {
  const index = criteria.findIndex((criterion, at) => (exitCodes[at] ?? null) !== (criterion.expectedExit ?? 0));
  const failed = criteria[index];
  if (!failed) return null;
  return `recorded command exited ${String(exitCodes[index] ?? null)}, expected ${failed.expectedExit ?? 0}: ${failed.command}`;
}

export type CapturedStepEvidence =
  | {
      /** sha256 of Conductor's manifest: the run's evidence hash. */
      readonly hash: string;
      /** Absolute path of the manifest, in Conductor's state folder. */
      readonly path: string;
      /** The first recorded command that did not exit as expected, or null. */
      readonly failure: string | null;
    }
  | {
      readonly hash: null;
      readonly path: null;
      /** The recorder could not run, or a cwd left the project; a retry repeats it. */
      readonly failure: string;
    };

/**
 * Conductor runs a step's recorded commands itself and keeps the casts in its
 * own state folder. Nothing the agent writes in the project is accepted as a
 * recording: the agent cannot forge a cast, and a step never waits for one.
 */
export async function captureStepEvidence(input: {
  readonly stateDir: string;
  readonly stepId: string;
  readonly runId: string;
  readonly cwd: string;
  readonly now: number;
  readonly recordedCriteria: readonly CommandCriterion[];
}): Promise<CapturedStepEvidence> {
  try {
    const evidence = await captureEvidence({
      outputRoot: join(input.stateDir, "evidence", "steps"),
      stepId: input.stepId,
      runId: input.runId,
      cwd: input.cwd,
      now: input.now,
      commands: recordedCommandSpecs(input.recordedCriteria, input.cwd),
    });
    return {
      hash: evidence.manifestHash,
      path: evidence.manifestPath,
      failure: recordedExitFailure(
        input.recordedCriteria,
        evidence.manifest.commands.map((command) => command.exitCode),
      ),
    };
  } catch (error) {
    return { hash: null, path: null, failure: `recorded commands could not run: ${String(error)}` };
  }
}

export interface StepEvidenceGap {
  readonly action: "step.dogfood_missing" | "step.recording_missing";
  readonly reason: string;
}

/**
 * The first gap in the agent's own work products for a passed step: a claimed
 * dogfood record or recording bundle. These are the agent's deliverables and
 * are audited in depth; Conductor's own evidence is captured, never read here.
 */
export function stepEvidenceGap(step: StepRow, root: string): StepEvidenceGap | null {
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

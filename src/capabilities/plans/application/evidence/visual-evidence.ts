import {
  type ArtifactCriterion,
  artifactCriteria,
} from "#src/capabilities/plans/application/evidence/artifact-criteria.ts";
import type { StepInput } from "#src/capabilities/plans/domain/plan.ts";
import { ConductorError } from "#src/shared/core.ts";

function isScreenshot(criterion: ArtifactCriterion): boolean {
  return typeof criterion.mediaType === "string" && criterion.mediaType.startsWith("image/");
}

/** A UI surface is a path or file that a person looks at. */
export function touchesUiSurface(step: {
  title: string;
  description: string;
  acceptance?: unknown[] | undefined;
}): boolean {
  const text = `${step.title} ${step.description} ${JSON.stringify(step.acceptance ?? [])}`;
  // `.vela` is a test workload, never a UI signal for Conductor.
  // A real file is meant: ".ts/.tsx" names a language, and ~/Desktop/ is a place on the owner's computer.
  return /(^|[\s/])(ui|desktop|web)\//.test(text) || /[\w\])]\.(tsx|jsx|html|css|scss)\b/i.test(text);
}

function evidencePath(key: string): string {
  const name = key.trim().replace(/[^a-zA-Z0-9._-]+/g, "-") || "step";
  return `.conductor/evidence/${name}.png`;
}

function evidenceCriterion(key: string): ArtifactCriterion {
  return { kind: "artifact", path: evidencePath(key), mediaType: "image/png", minBytes: 1024 };
}

/**
 * A UI step always carries screenshot evidence. A step that already names one
 * keeps it; a step that names only a video is refused, because a recording is
 * not a still that an agent can inspect cheaply.
 */
export function ensureVisualEvidence(steps: readonly StepInput[], isEnabled: boolean): StepInput[] {
  if (!isEnabled) return steps.map((step) => ({ ...step }));
  return steps.map((step) => {
    if (!touchesUiSurface(step)) return step;
    const artifacts = artifactCriteria(step.acceptance);
    if (artifacts.length === 0) {
      return { ...step, acceptance: [...(step.acceptance ?? []), evidenceCriterion(step.key)] };
    }
    if (!artifacts.some(isScreenshot)) {
      throw new ConductorError(
        "invalid_input",
        `step ${step.key} touches a UI surface but has no screenshot artifact (mediaType image/*)`,
        { stepKey: step.key, mediaTypes: artifacts.map((artifact) => artifact.mediaType ?? null) },
      );
    }
    return step;
  });
}

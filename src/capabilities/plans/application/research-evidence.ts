import { detectResearchTriggers, researchArtifactPath, researchText } from "#src/agent/research.ts";
import type { StepInput } from "#src/capabilities/plans/domain/plan.ts";

interface ArtifactCriterion {
  kind: "artifact";
  path: string;
  mediaType?: string;
  minBytes?: number;
  mustChange?: boolean;
}

function isArtifact(candidate: unknown): candidate is ArtifactCriterion {
  return typeof candidate === "object" && candidate !== null && "kind" in candidate && candidate.kind === "artifact";
}

function isResearchArtifact(criterion: ArtifactCriterion): boolean {
  return criterion.path.startsWith(".conductor/research/");
}

/**
 * A step that depends on a fact it cannot know from the repository carries a
 * research artifact criterion. The artifact is where the citations live, so
 * "I checked the docs" becomes a file with URLs and excerpts.
 */
export function ensureResearchEvidence(steps: readonly StepInput[], isEnabled: boolean): StepInput[] {
  if (!isEnabled) return steps.map((step) => ({ ...step }));
  return steps.map((step) => {
    if (!detectResearchTriggers(researchText(step)).length) return step;
    const artifacts = (step.acceptance ?? []).filter(isArtifact);
    if (artifacts.some(isResearchArtifact)) return step;
    return {
      ...step,
      acceptance: [
        ...(step.acceptance ?? []),
        {
          kind: "artifact",
          path: researchArtifactPath(step.key),
          mediaType: "application/json",
          minBytes: 64,
        },
      ],
    };
  });
}

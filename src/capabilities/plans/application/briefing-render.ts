import { latestFact, publishFact } from "#src/capabilities/facts/index.ts";
import { type BriefingHost, type BriefingInput, briefingInput } from "#src/capabilities/plans/application/briefing.ts";

/** The first message a plan receives. */
export function renderBriefing(input: BriefingInput): string {
  const stepList = input.acceptance.steps.map((step) => step.key).join(", ") || "none";
  return [
    `Plan: ${input.title}`,
    `Plan id: ${input.planId}`,
    `Acceptance: steps ${stepList}; final checks ${input.acceptance.finalCheck.length}`,
    `Budget: day tokens ${input.budget.dayTokens ?? "none"}, minutes ${
      input.budget.dayMinutes ?? "none"
    }, attempts ${input.budget.dayAttempts ?? "none"}, concurrent ${input.budget.dayConcurrent ?? "none"}`,
    `Repo: ${input.repo.workspaceRoot}; branch ${input.repo.branch ?? "none"}; base ${input.repo.baseCommit ?? "none"}`,
    `Verification: conductor check ${input.verification.checker}; visual ${input.verification.requireVisualEvidence}, research ${
      input.verification.requireResearchEvidence
    }, dogfood ${input.verification.requireDogfood}`,
  ].join("\n");
}

export interface BriefingVersion {
  readonly version: number;
  readonly text: string;
  readonly title: string;
}

/**
 * Persists the rendered briefing as a versioned fact. The same text reuses the
 * existing version; a changed text appends the next one and never drops the
 * old rows.
 */
export function publishBriefing(host: BriefingHost, planId: string): BriefingVersion | null {
  const input = briefingInput(host, planId);
  if (!input) return null;
  const text = renderBriefing(input);
  const previous = latestFact(host.db, { author: "briefing", subject: planId });
  if (previous && previous.claim === text) {
    return { version: previous.version, text, title: input.title };
  }
  const fact = publishFact(host.db, {
    author: "briefing",
    scope: "node",
    subject: planId,
    claim: text,
    evidence: [{ kind: "briefing", planId }],
    version: (previous?.version ?? 0) + 1,
    now: host.now,
  });
  return { version: fact.version, text, title: input.title };
}

import type { Database } from "bun:sqlite";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";

interface ReviewFacts {
  readonly planId: string;
  readonly branch: string;
  readonly commit: string;
}

interface ReviewVerdict {
  readonly decision: "pass" | "block";
  readonly model: string;
  readonly promptHash: string;
  readonly critiqueHash: string | null;
  readonly diffHash: string;
  readonly findings: unknown;
}

/** One review produces one hash-chained truth event, whatever its chunk count. */
export function recordReview(db: Database, facts: ReviewFacts, verdict: ReviewVerdict, now: number): void {
  appendTruthEvent(db, {
    stepId: null,
    runId: null,
    event: "merge.reviewed",
    commitSha: facts.commit || null,
    payload: {
      planId: facts.planId,
      branch: facts.branch,
      decision: verdict.decision,
      model: verdict.model,
      promptHash: verdict.promptHash,
      critiqueHash: verdict.critiqueHash,
      diffHash: verdict.diffHash,
      findings: verdict.findings,
    },
    now,
  });
}

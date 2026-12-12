import type { Database } from "bun:sqlite";
import {
  MAX_CHUNKS,
  MAX_TOTAL_DIFF_CHARS,
  REVIEW_LIMIT,
  splitMergeDiff,
} from "#src/capabilities/truth/application/merge-diff.ts";
import { finding } from "#src/capabilities/truth/application/merge-findings.ts";
import { buildReviewPrompt } from "#src/capabilities/truth/application/merge-referee-prompt.ts";
import type {
  MergeFacts,
  MergeFinding,
  MergeReviewOptions,
  MergeVerdict,
} from "#src/capabilities/truth/application/merge-referee-types.ts";
import { hardFindings, modelReview } from "#src/capabilities/truth/application/merge-review.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

export {
  buildCritiquePrompt,
  buildReviewPrompt,
  type CritiqueReply,
  type ReviewFinding,
  type ReviewReply,
} from "#src/capabilities/truth/application/merge-referee-prompt.ts";
export {
  GATE_PATHS,
  type MergeCheck,
  type MergeFacts,
  type MergeFinding,
  type MergeModel,
  type MergeReviewOptions,
  type MergeSecret,
  type MergeVerdict,
} from "#src/capabilities/truth/application/merge-referee-types.ts";
export { hardFindings } from "#src/capabilities/truth/application/merge-review.ts";

export async function reviewMerge(facts: MergeFacts, options: MergeReviewOptions): Promise<MergeVerdict> {
  const diffHash = sha256(facts.diff);
  const hardList = hardFindings(facts);
  let findings = hardList;
  let promptHash = sha256(buildReviewPrompt(facts));
  let critiqueHash: string | null = null;
  let model = "hard-checks";

  if (hardList.length === 0) {
    const reviewOutcome = await modelReview(facts, options);
    findings = reviewOutcome.findings;
    promptHash = reviewOutcome.promptHash;
    critiqueHash = reviewOutcome.critiqueHash;
    model = reviewOutcome.model;
  }

  const decision = findings.length === 0 ? "pass" : "block";
  const verdict: MergeVerdict = {
    decision,
    findings,
    model,
    promptHash,
    critiqueHash,
    diffHash,
    reviewedAt: options.now,
  };

  if (options.db) recordReview(options.db, facts, verdict, options.now);
  return verdict;
}

function chunkVerdict(
  facts: MergeFacts,
  options: MergeReviewOptions,
  diffHash: string,
  findings: MergeFinding[],
  decision: "pass" | "block",
): MergeVerdict {
  return {
    decision,
    findings,
    model: "hard-checks",
    promptHash: sha256(buildReviewPrompt({ ...facts, diff: "" })),
    critiqueHash: null,
    diffHash,
    reviewedAt: options.now,
  };
}

function aggregateHash(hashes: readonly string[]): string {
  return sha256(hashes.join("\n"));
}

/**
 * Reviews the whole diff, chunk by chunk, when it is too large for one prompt.
 * Hard checks run once on the full facts; the model sees every changed line.
 */
export async function reviewMergeChunks(facts: MergeFacts, options: MergeReviewOptions): Promise<MergeVerdict> {
  const diffHash = sha256(facts.diff);
  const hardList = hardFindings({ ...facts, diff: "" });
  if (hardList.length > 0) {
    const verdict: MergeVerdict = {
      decision: "block",
      findings: hardList,
      model: "hard-checks",
      promptHash: sha256(buildReviewPrompt({ ...facts, diff: "" })),
      critiqueHash: null,
      diffHash,
      reviewedAt: options.now,
    };
    if (options.db) recordReview(options.db, facts, verdict, options.now);
    return verdict;
  }

  if (facts.diff.length > MAX_TOTAL_DIFF_CHARS) {
    const verdict: MergeVerdict = {
      decision: "block",
      findings: [finding("hard", "diff_too_large", `${facts.diff.length} characters exceeds ${MAX_TOTAL_DIFF_CHARS}`)],
      model: "hard-checks",
      promptHash: sha256(buildReviewPrompt({ ...facts, diff: "" })),
      critiqueHash: null,
      diffHash,
      reviewedAt: options.now,
    };
    if (options.db) recordReview(options.db, facts, verdict, options.now);
    return verdict;
  }

  if (facts.diff.trim().length === 0) {
    const verdict = chunkVerdict(facts, options, diffHash, [], "pass");
    if (options.db) recordReview(options.db, facts, verdict, options.now);
    return verdict;
  }

  const chunks = splitMergeDiff(facts.diff);
  if (chunks.length === 0 || chunks.length > MAX_CHUNKS) {
    const verdict: MergeVerdict = {
      decision: "block",
      findings: [finding("hard", "diff_too_large", `${facts.diff.length} characters in ${chunks.length} chunks`)],
      model: "hard-checks",
      promptHash: sha256(buildReviewPrompt({ ...facts, diff: "" })),
      critiqueHash: null,
      diffHash,
      reviewedAt: options.now,
    };
    if (options.db) recordReview(options.db, facts, verdict, options.now);
    return verdict;
  }

  const outcomeMap = new Map<number, Awaited<ReturnType<typeof modelReview>>>();
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < chunks.length) {
      const index = nextIndex;
      nextIndex += 1;
      const chunk = chunks[index];
      if (!chunk) continue;
      outcomeMap.set(
        index,
        await modelReview(
          { ...facts, diff: chunk.diff, changedPaths: chunk.paths, addedPaths: facts.addedPaths },
          options,
        ),
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(REVIEW_LIMIT, chunks.length) }, worker));

  const findings: MergeFinding[] = [];
  const promptList: string[] = [];
  const critiqueList: string[] = [];
  let model = options.modelName ?? "injected";
  const outcomeList = [...outcomeMap.entries()].sort((left, right) => left[0] - right[0]).map((entry) => entry[1]);
  for (const outcome of outcomeList) {
    findings.push(...outcome.findings);
    promptList.push(outcome.promptHash);
    if (outcome.critiqueHash) critiqueList.push(outcome.critiqueHash);
    model = outcome.model;
  }

  const verdict: MergeVerdict = {
    decision: findings.length === 0 ? "pass" : "block",
    findings,
    model,
    promptHash: aggregateHash(promptList),
    critiqueHash: critiqueList.length > 0 ? aggregateHash(critiqueList) : null,
    diffHash,
    reviewedAt: options.now,
  };
  if (options.db) recordReview(options.db, facts, verdict, options.now);
  return verdict;
}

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

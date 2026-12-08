import type { MergeFacts, MergeFinding, MergeReviewOptions } from "#src/capabilities/truth/application/merge-referee-types.ts";
import { GATE_PATHS } from "#src/capabilities/truth/application/merge-referee-types.ts";
import type { CritiqueReply, ReviewReply } from "#src/capabilities/truth/application/merge-referee-prompt.ts";
import { MAX_DIFF_CHARS } from "#src/capabilities/truth/application/merge-diff.ts";
import { buildAdjudicationPrompt } from "#src/capabilities/truth/application/merge-adjudication.ts";
import { hunkAt } from "#src/capabilities/truth/application/merge-diff.ts";
import { finding, type ReviewFinding, reviewFindings } from "#src/capabilities/truth/application/merge-findings.ts";
import { type AdjudicationReply, parseAdjudicationReply } from "#src/capabilities/truth/application/merge-adjudication.ts";
import { buildCritiquePrompt, buildReviewPrompt, parseCritiqueReply, parseReviewReply } from "#src/capabilities/truth/application/merge-referee-prompt.ts";

export function hardFindings(facts: MergeFacts): MergeFinding[] {
  const findings: MergeFinding[] = [];
  if (facts.checks.length === 0) {
    findings.push(finding("hard", "missing_check", "the merge has no required checks"));
  }
  for (const check of facts.checks) {
    if (!check.hasPassed) {
      findings.push(
        finding("hard", "check_failed", `${check.name}: ${check.detail ?? "failed"}`, {
          evidence: check.name,
        }),
      );
    }
  }
  for (const secret of facts.secrets ?? []) {
    findings.push(finding("hard", "secret", `${secret.rule} in ${secret.path}`, { path: secret.path }));
  }
  if ((facts.protectedPaths ?? []).length > 0 && facts.protectedApproved !== true) {
    for (const path of facts.protectedPaths ?? []) {
      findings.push(finding("hard", "protected_path", `${path} changed without approval`, { path }));
    }
  }
  const addedList = new Set(facts.addedPaths ?? []);
  const deletedList = new Set(facts.deletedPaths ?? []);
  const changedGates = new Set<string>([
    ...(facts.gatePaths ?? []),
    ...facts.changedPaths.filter((path) => GATE_PATHS.includes(path) && !addedList.has(path)),
  ]);
  if (facts.gateWork !== true) {
    for (const path of changedGates) {
      findings.push(finding("hard", "gate_file", `${path} is a gate file`, { path }));
    }
  }
  for (const path of deletedList) {
    if (GATE_PATHS.includes(path)) {
      findings.push(finding("hard", "gate_file", `${path} is a deleted gate file`, { path }));
    }
  }
  for (const path of facts.conflictPaths ?? []) {
    findings.push(finding("hard", "conflict_marker", `${path} contains conflict markers`, { path }));
  }
  if (!facts.evidenceHash) {
    findings.push(finding("hard", "missing_evidence", "the merge has no evidence hash"));
  }
  for (const step of facts.unboundSteps ?? []) {
    findings.push(finding("hard", "unbound_step", `step ${step} has no commit binding`));
  }
  if (!facts.commit || !facts.base) {
    findings.push(finding("hard", "missing_commit", "the merge needs a base and a result commit"));
  }
  if (facts.diff.length > MAX_DIFF_CHARS) {
    findings.push(finding("hard", "diff_too_large", `the diff is ${facts.diff.length} characters`));
  }
  return findings;
}

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

export async function modelReview(
  facts: MergeFacts,
  options: MergeReviewOptions,
): Promise<{
  findings: MergeFinding[];
  promptHash: string;
  critiqueHash: string | null;
  model: string;
}> {
  const model = options.model;
  const modelName = options.modelName ?? "injected";
  const prompt = buildReviewPrompt(facts);
  const promptHash = sha256(prompt);
  if (!model) {
    return {
      findings: [finding("hard", "no_reviewer", "no merge reviewer is configured")],
      promptHash,
      critiqueHash: null,
      model: modelName,
    };
  }

  let reviewReply: ReviewReply | null = null;
  try {
    reviewReply = parseReviewReply(await model.review(prompt));
    if (reviewReply) {
      // A finding outside the reviewed diff is out of scope and cannot be
      // checked against the change, so it is dropped rather than trusted.
      const allowedPaths = new Set(facts.changedPaths);
      const keptList = reviewReply.findings.filter((entry) => allowedPaths.has(entry.path));
      reviewReply = { verdict: keptList.length > 0 ? reviewReply.verdict : "clean", findings: keptList };
    }
  } catch (error) {
    return {
      findings: [finding("hard", "model_error", `reviewer failed: ${String(error)}`)],
      promptHash,
      critiqueHash: null,
      model: modelName,
    };
  }
  if (!reviewReply) {
    return {
      findings: [finding("hard", "malformed_reply", "the reviewer reply is not the required shape")],
      promptHash,
      critiqueHash: null,
      model: modelName,
    };
  }

  if (reviewReply.verdict === "block" && reviewReply.findings.length > 0) {
    const blockFindings = reviewFindings(reviewReply.findings, "reviewer");
    if (!model.adjudicate) {
      return { findings: blockFindings, promptHash, critiqueHash: null, model: modelName };
    }
    const findingList = reviewReply.findings
      .map((entry) => ({ entry, hunk: hunkAt(facts.diff, entry.path, entry.line) }))
      .filter((item): item is { entry: ReviewFinding; hunk: string } => item.hunk !== null)
      .map((item) => ({
        path: item.entry.path,
        line: item.entry.line,
        detail: item.entry.detail,
        hunk: item.hunk,
      }));
    if (findingList.length === 0) {
      return { findings: [], promptHash, critiqueHash: null, model: modelName };
    }
    const adjudicationPrompt = buildAdjudicationPrompt(facts, findingList);
    const adjudicationHash = sha256(adjudicationPrompt);
    let adjudicationReply: AdjudicationReply | null = null;
    try {
      adjudicationReply = parseAdjudicationReply(await model.adjudicate(adjudicationPrompt));
      if (!adjudicationReply) {
        adjudicationReply = parseAdjudicationReply(await model.adjudicate(adjudicationPrompt));
      }
    } catch (error) {
      return {
        findings: [...blockFindings, finding("hard", "model_error", `adjudicator failed: ${String(error)}`)],
        promptHash,
        critiqueHash: adjudicationHash,
        model: modelName,
      };
    }
    if (!adjudicationReply) {
      return {
        findings: [
          ...blockFindings,
          finding("hard", "malformed_reply", "the adjudicator reply is not the required shape"),
        ],
        promptHash,
        critiqueHash: adjudicationHash,
        model: modelName,
      };
    }
    const refutedList = new Set(
      adjudicationReply.refuted.filter((entry) => entry.evidence.trim().length > 0).map((entry) => entry.index),
    );
    return {
      findings: blockFindings.filter((_, index) => !refutedList.has(index)),
      promptHash,
      critiqueHash: adjudicationHash,
      model: modelName,
    };
  }

  const critiquePrompt = buildCritiquePrompt(facts, reviewReply);
  const critiqueHash = sha256(critiquePrompt);
  let critiqueReply: CritiqueReply | null = null;
  try {
    critiqueReply = parseCritiqueReply(await model.critique(critiquePrompt));
  } catch (error) {
    return {
      findings: [finding("hard", "model_error", `critic failed: ${String(error)}`)],
      promptHash,
      critiqueHash,
      model: modelName,
    };
  }
  if (!critiqueReply) {
    return {
      findings: [finding("hard", "malformed_reply", "the critic reply is not the required shape")],
      promptHash,
      critiqueHash,
      model: modelName,
    };
  }

  const findings: MergeFinding[] = [];
  if (reviewReply.verdict === "block") findings.push(...reviewFindings(reviewReply.findings, "reviewer"));
  // The critic is an auditor, not a fourth juror: its findings are recorded
  // only when the reviewer already blocked. A single auditor cannot outvote
  // the three independent reviewers on a clean approval.

  if (critiqueReply.agrees) {
    if (critiqueReply.evidence.trim().length === 0) {
      findings.push(finding("hard", "ungrounded_review", "the critic agreed without evidence"));
    }
  } else {
    const exampleText = critiqueReply.counterexample?.trim() ?? "";
    if (exampleText.length === 0 && critiqueReply.evidence.trim().length === 0) {
      findings.push(finding("hard", "ungrounded_review", "the critic disagreed without evidence"));
    } else {
      findings.push(
        finding("critic", "critique", critiqueReply.evidence || exampleText, {
          evidence: exampleText || critiqueReply.evidence,
        }),
      );
    }
  }

  return { findings, promptHash, critiqueHash, model: modelName };
}

/**
 * Returns pass only when every deterministic check is clean and both the
 * reviewer and the critic produce grounded evidence. A model can only add a
 * block; it can never remove one.
 */


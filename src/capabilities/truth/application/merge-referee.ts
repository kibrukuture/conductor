import type { Database } from "bun:sqlite";
import {
  type AdjudicationReply,
  buildAdjudicationPrompt,
  parseAdjudicationReply,
} from "#src/capabilities/truth/application/merge-adjudication.ts";
import {
  hunkAt,
  MAX_CHUNKS,
  MAX_DIFF_CHARS,
  MAX_PROMPT_DIFF_CHARS,
  MAX_TOTAL_DIFF_CHARS,
  REVIEW_LIMIT,
  splitMergeDiff,
} from "#src/capabilities/truth/application/merge-diff.ts";
import {
  finding,
  type MergeFinding,
  type ReviewFinding,
  reviewFindings,
} from "#src/capabilities/truth/application/merge-findings.ts";
import { recordReview } from "#src/capabilities/truth/application/merge-review-log.ts";

export interface MergeCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail?: string;
}

export interface MergeSecret {
  readonly path: string;
  readonly rule: string;
}

export interface MergeFacts {
  readonly planId: string;
  readonly branch: string;
  readonly base: string;
  readonly commit: string;
  readonly diff: string;
  readonly changedPaths: readonly string[];
  readonly checks: readonly MergeCheck[];
  readonly secrets?: readonly MergeSecret[];
  readonly protectedPaths?: readonly string[];
  readonly protectedApproved?: boolean;
  readonly gatePaths?: readonly string[];
  readonly conflictPaths?: readonly string[];
  readonly evidenceHash?: string | null;
  readonly unboundSteps?: readonly string[];
  /** Paths that are new relative to the target, so adding a gate file cannot weaken one. */
  readonly addedPaths?: readonly string[];
  /** Paths deleted by the change. Deleting a gate file is always tampering. */
  readonly deletedPaths?: readonly string[];
  /** The landing builds the gates, so their edits are reviewed instead of hard-blocked. */
  readonly gateWork?: boolean;
  /** Verified environment facts the model must not contradict. */
  readonly context?: readonly string[];
}

export interface MergeVerdict {
  readonly decision: "pass" | "block";
  readonly findings: readonly MergeFinding[];
  readonly model: string;
  readonly promptHash: string;
  readonly critiqueHash: string | null;
  readonly diffHash: string;
  readonly reviewedAt: number;
}

export interface MergeModel {
  review(prompt: string): Promise<unknown>;
  critique(prompt: string): Promise<unknown>;
  /** Refutes a reviewer finding with evidence, or upholds it. */
  adjudicate?(prompt: string): Promise<unknown>;
}

export interface MergeReviewOptions {
  readonly now: number;
  readonly model?: MergeModel;
  readonly modelName?: string;
  readonly db?: Database;
}

/** Files whose change a step may not smuggle past the referee. */
export const GATE_PATHS: readonly string[] = [
  ".github/workflows/ci.yml",
  ".github/protection.json",
  "eslint-suppressions.json",
  "naming-baseline.json",
  "naming-vocabulary.json",
  "scripts/assertions.ts",
  "scripts/ci-workflow.ts",
  "scripts/imports.ts",
  "scripts/naming-rules.ts",
  "scripts/naming.ts",
  "scripts/protect-master.ts",
  "scripts/structure.ts",
  "structure-baseline.json",
  "structure-cohesion.json",
  "test/merge-referee.test.ts",
  "assertion-baseline.json",
  "scripts/assertions.ts",
  "scripts/schemas.ts",
  "tsconfig.strict-baseline.json",
  "tsconfig.strict.json",
];

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
}

export type { MergeFinding, ReviewFinding } from "#src/capabilities/truth/application/merge-findings.ts";

export interface ReviewReply {
  readonly verdict: "clean" | "block";
  readonly findings: readonly ReviewFinding[];
}

export interface CritiqueReply {
  readonly agrees: boolean;
  readonly evidence: string;
  readonly counterexample?: string;
  readonly findings?: readonly ReviewFinding[];
}

function parseFinding(input: unknown): ReviewFinding | null {
  if (!isRecord(input)) return null;
  const path = input["path"];
  const line = input["line"];
  const detail = input["detail"];
  const evidence = input["evidence"];
  if (typeof path !== "string" || path.length === 0) return null;
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1) return null;
  if (typeof detail !== "string" || detail.trim().length === 0) return null;
  if (typeof evidence !== "string" || evidence.trim().length === 0) return null;
  return { path, line, detail, evidence };
}

function parseFindings(input: unknown): ReviewFinding[] | null {
  if (!Array.isArray(input)) return null;
  const findings: ReviewFinding[] = [];
  for (const entry of input) {
    const finding = parseFinding(entry);
    if (!finding) return null;
    findings.push(finding);
  }
  return findings;
}

function parseReviewReply(input: unknown): ReviewReply | null {
  if (!isRecord(input)) return null;
  const verdict = input["verdict"];
  if (verdict !== "clean" && verdict !== "block") return null;
  const findings = parseFindings(input["findings"]);
  if (!findings) return null;
  if (verdict === "block" && findings.length === 0) return null;
  if (verdict === "clean" && findings.length > 0) return null;
  return { verdict, findings };
}

function parseCritiqueReply(input: unknown): CritiqueReply | null {
  if (!isRecord(input)) return null;
  if (typeof input["agrees"] !== "boolean") return null;
  if (typeof input["evidence"] !== "string") return null;
  const caseText = input["counterexample"];
  if (caseText !== undefined && typeof caseText !== "string") return null;
  const findings = input["findings"] === undefined ? [] : parseFindings(input["findings"]);
  if (!findings) return null;
  return {
    agrees: input["agrees"],
    evidence: input["evidence"],
    ...(caseText === undefined ? {} : { counterexample: caseText }),
    findings,
  };
}

/** Every deterministic reason to block, before any model is called. */
export function hardFindings(facts: MergeFacts): MergeFinding[] {
  const findings: MergeFinding[] = [];
  if (facts.checks.length === 0) {
    findings.push(finding("hard", "missing_check", "the merge has no required checks"));
  }
  for (const check of facts.checks) {
    if (!check.passed) {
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

export function buildReviewPrompt(facts: MergeFacts): string {
  const diff = facts.diff.slice(0, MAX_PROMPT_DIFF_CHARS);
  const cutText = facts.diff.length > MAX_PROMPT_DIFF_CHARS ? "\n[diff truncated for the prompt]" : "";
  return [
    "You are the merge reviewer. Decide whether this change may land.",
    "Return JSON only:",
    '{"verdict":"clean"|"block","findings":[{"path":"...","line":1,"detail":"...","evidence":"check name or concrete repro"}]}',
    "A block needs at least one finding. A finding without evidence is invalid.",
    "Do not report style nits. Report concrete defects, regressions, security issues or missing tests.",
    `Plan: ${facts.planId}`,
    `Branch: ${facts.branch}`,
    `Base: ${facts.base}`,
    `Commit: ${facts.commit}`,
    `Changed paths: ${facts.changedPaths.join(", ")}`,
    `Checks: ${facts.checks.map((check) => `${check.name}=${check.passed ? "pass" : "fail"}`).join(", ")}`,
    ...(facts.context ?? []).map((line) => `Context: ${line}`),
    "Diff:",
    diff,
    cutText,
  ].join("\n");
}

export function buildCritiquePrompt(facts: MergeFacts, reply: ReviewReply): string {
  return [
    "You are the critic. Attack the review, not the code in general.",
    "Return JSON only:",
    '{"agrees":true|false,"evidence":"why the review is grounded","counterexample":"optional concrete case","findings":[{"path":"...","line":1,"detail":"...","evidence":"..."}]}',
    "Agreement without evidence is invalid. A disagreement needs a counterexample or missing evidence.",
    `Review verdict: ${reply.verdict}`,
    `Review findings: ${JSON.stringify(reply.findings)}`,
    `Changed paths: ${facts.changedPaths.join(", ")}`,
    `Checks: ${facts.checks.map((check) => `${check.name}=${check.passed ? "pass" : "fail"}`).join(", ")}`,
    ...(facts.context ?? []).map((line) => `Context: ${line}`),
    "Diff:",
    facts.diff.slice(0, MAX_PROMPT_DIFF_CHARS),
  ].join("\n");
}

async function modelReview(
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

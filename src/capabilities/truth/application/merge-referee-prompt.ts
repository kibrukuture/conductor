import { MAX_PROMPT_DIFF_CHARS } from "#src/capabilities/truth/application/merge-diff.ts";
import type { ReviewFinding } from "#src/capabilities/truth/application/merge-findings.ts";
import type { MergeFacts } from "#src/capabilities/truth/application/merge-referee-types.ts";
import { asRecord } from "#src/shared/core.ts";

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
  const inputRecord = asRecord(input);
  if (!inputRecord) return null;
  const path = inputRecord["path"];
  const line = inputRecord["line"];
  const detail = inputRecord["detail"];
  const evidence = inputRecord["evidence"];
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

export function parseReviewReply(input: unknown): ReviewReply | null {
  const inputRecord = asRecord(input);
  if (!inputRecord) return null;
  const verdict = inputRecord["verdict"];
  if (verdict !== "clean" && verdict !== "block") return null;
  const findings = parseFindings(inputRecord["findings"]);
  if (!findings) return null;
  if (verdict === "block" && findings.length === 0) return null;
  if (verdict === "clean" && findings.length > 0) return null;
  return { verdict, findings };
}

export function parseCritiqueReply(input: unknown): CritiqueReply | null {
  const inputRecord = asRecord(input);
  if (!inputRecord) return null;
  if (typeof inputRecord["agrees"] !== "boolean") return null;
  if (typeof inputRecord["evidence"] !== "string") return null;
  const caseText = inputRecord["counterexample"];
  if (caseText !== undefined && typeof caseText !== "string") return null;
  const findings = inputRecord["findings"] === undefined ? [] : parseFindings(inputRecord["findings"]);
  if (!findings) return null;
  return {
    agrees: inputRecord["agrees"],
    evidence: inputRecord["evidence"],
    ...(caseText === undefined ? {} : { counterexample: caseText }),
    findings,
  };
}

/** Every deterministic reason to block, before any model is called. */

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
    `Checks: ${facts.checks.map((check) => `${check.name}=${check.hasPassed ? "pass" : "fail"}`).join(", ")}`,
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
    `Checks: ${facts.checks.map((check) => `${check.name}=${check.hasPassed ? "pass" : "fail"}`).join(", ")}`,
    ...(facts.context ?? []).map((line) => `Context: ${line}`),
    "Diff:",
    facts.diff.slice(0, MAX_PROMPT_DIFF_CHARS),
  ].join("\n");
}

/** One finding plus the only hunk the judge is allowed to see. */
export interface AdjudicationItem {
  readonly path: string;
  readonly line: number;
  readonly detail: string;
  readonly hunk: string;
}

export interface AdjudicationFacts {
  readonly planId: string;
  readonly context?: readonly string[] | undefined;
}

export interface AdjudicationReply {
  readonly upheld: readonly { readonly index: number; readonly evidence: string }[];
  readonly refuted: readonly { readonly index: number; readonly evidence: string }[];
}

function parseDecisionList(input: unknown): { index: number; evidence: string }[] | null {
  if (!Array.isArray(input)) return null;
  const list: { index: number; evidence: string }[] = [];
  for (const entry of input) {
    const entryRecord = asRecord(entry);
    if (!entryRecord) return null;
    if (typeof entryRecord["index"] !== "number" || typeof entryRecord["evidence"] !== "string") return null;
    list.push({ index: entryRecord["index"], evidence: entryRecord["evidence"] });
  }
  return list;
}

export function parseAdjudicationReply(input: unknown): AdjudicationReply | null {
  const inputRecord = asRecord(input);
  if (!inputRecord) return null;
  const upheldList = parseDecisionList(inputRecord["upheld"]);
  const refutedList = parseDecisionList(inputRecord["refuted"]);
  if (!upheldList || !refutedList) return null;
  return { upheld: upheldList, refuted: refutedList };
}

/**
 * A blind reproduction check: the judge sees one claim and one hunk, not the
 * reviewer's reasoning or the rest of the diff. A finding it cannot reproduce
 * is dropped; a failed or malformed check fails closed.
 */
export function buildAdjudicationPrompt(facts: AdjudicationFacts, findingList: readonly AdjudicationItem[]): string {
  const blocks = findingList.map(
    (entry, index) => `[${index}] ${entry.path}:${entry.line} claim: ${entry.detail}\nHunk:\n${entry.hunk}`,
  );
  return [
    "You are an independent verifier. Your job is to reproduce or reject each claim from its hunk alone.",
    "You do not see the reviewer's reasoning. Do not trust the claim.",
    "Return JSON only:",
    '{"upheld":[{"index":0,"evidence":"quote the changed line that proves it"}],"refuted":[{"index":1,"evidence":"why the hunk does not show this"}]}',
    "Uphold only when the hunk itself demonstrates a concrete defect: a removed check, an unhandled error, a wrong condition, a security hole.",
    "Refute when the hunk does not show the claim, the claim misreads the code, or the behaviour is correct.",
    ...(facts.context ?? []).map((line) => `Context: ${line}`),
    ...blocks,
  ].join("\n\n");
}

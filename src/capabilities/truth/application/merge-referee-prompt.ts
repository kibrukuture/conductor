import type { MergeFacts } from "#src/capabilities/truth/application/merge-referee-types.ts";
import type { ReviewFinding } from "#src/capabilities/truth/application/merge-findings.ts";
import { MAX_PROMPT_DIFF_CHARS } from "#src/capabilities/truth/application/merge-diff.ts";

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

export function parseReviewReply(input: unknown): ReviewReply | null {
  if (!isRecord(input)) return null;
  const verdict = input["verdict"];
  if (verdict !== "clean" && verdict !== "block") return null;
  const findings = parseFindings(input["findings"]);
  if (!findings) return null;
  if (verdict === "block" && findings.length === 0) return null;
  if (verdict === "clean" && findings.length > 0) return null;
  return { verdict, findings };
}

export function parseCritiqueReply(input: unknown): CritiqueReply | null {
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

import { MAX_PROMPT_DIFF_CHARS } from "#src/capabilities/truth/application/merge-limits.ts";

/** The slice of merge facts the adjudication prompt reads. */
interface AdjudicationFacts {
  readonly planId: string;
  readonly changedPaths: readonly string[];
  readonly context?: readonly string[];
  readonly diff: string;
}

interface AdjudicationFinding {
  readonly path: string;
  readonly line: number;
  readonly detail: string;
  readonly evidence: string;
}

export interface AdjudicationReply {
  readonly upheld: readonly { readonly index: number; readonly evidence: string }[];
  readonly refuted: readonly { readonly index: number; readonly evidence: string }[];
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
}

function parseDecisionList(input: unknown): { index: number; evidence: string }[] | null {
  if (!Array.isArray(input)) return null;
  const list: { index: number; evidence: string }[] = [];
  for (const entry of input) {
    if (!isRecord(entry)) return null;
    if (typeof entry["index"] !== "number" || typeof entry["evidence"] !== "string") return null;
    list.push({ index: entry["index"], evidence: entry["evidence"] });
  }
  return list;
}

export function parseAdjudicationReply(input: unknown): AdjudicationReply | null {
  if (!isRecord(input)) return null;
  const upheldList = parseDecisionList(input["upheld"]);
  const refutedList = parseDecisionList(input["refuted"]);
  if (!upheldList || !refutedList) return null;
  return { upheld: upheldList, refuted: refutedList };
}

/** A finding blocks unless the adjudicator refutes it with evidence from the diff. */
export function buildAdjudicationPrompt(facts: AdjudicationFacts, findings: readonly AdjudicationFinding[]): string {
  return [
    "You are the adjudicator. Decide every finding below: uphold or refute.",
    "Return JSON only:",
    '{"upheld":[{"index":0,"evidence":"..."}],"refuted":[{"index":1,"evidence":"..."}]}',
    "Refute only with concrete evidence from the diff: the cited line is correct, the file is complete, the version exists, or the behaviour is intentional and covered.",
    "Uphold a real defect. A finding you do not mention stays upheld.",
    `Plan: ${facts.planId}`,
    `Changed paths: ${facts.changedPaths.join(", ")}`,
    ...(facts.context ?? []).map((line) => `Context: ${line}`),
    "Findings:",
    ...findings.map(
      (entry, index) => `[${index}] ${entry.path}:${entry.line} ${entry.detail} | evidence: ${entry.evidence}`,
    ),
    "Diff:",
    facts.diff.slice(0, MAX_PROMPT_DIFF_CHARS),
  ].join("\n");
}

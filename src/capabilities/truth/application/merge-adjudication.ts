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

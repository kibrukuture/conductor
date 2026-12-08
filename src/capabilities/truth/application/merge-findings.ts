export interface MergeFinding {
  readonly source: "hard" | "reviewer" | "critic";
  readonly reason: string;
  readonly path?: string;
  readonly line?: number;
  readonly detail: string;
  readonly evidence?: string;
}

export interface ReviewFinding {
  readonly path: string;
  readonly line: number;
  readonly detail: string;
  readonly evidence: string;
}

export function finding(
  source: MergeFinding["source"],
  reason: string,
  detail: string,
  extra: { path?: string; line?: number; evidence?: string } = {},
): MergeFinding {
  return {
    source,
    reason,
    detail,
    ...(extra.path === undefined ? {} : { path: extra.path }),
    ...(extra.line === undefined ? {} : { line: extra.line }),
    ...(extra.evidence === undefined ? {} : { evidence: extra.evidence }),
  };
}

export function reviewFindings(reviews: readonly ReviewFinding[], source: MergeFinding["source"]): MergeFinding[] {
  return reviews.map((item) =>
    finding(source, "model_finding", item.detail, {
      path: item.path,
      line: item.line,
      evidence: item.evidence,
    }),
  );
}

export interface ModelReply {
  readonly verdict: "clean" | "block";
  readonly findings: readonly ReviewFinding[];
}

function keyOf(finding: ReviewFinding): string {
  return `${finding.path}\u0000${finding.line}\u0000${finding.detail}`;
}

/**
 * A finding blocks only when every independent reviewer reports a finding on
 * the same path. A split vote is advisory: review precision at this scale is
 * far below what a single veto needs.
 */
export function consensusReply(replies: readonly ModelReply[]): ModelReply {
  if (replies.length < 2) throw new Error("consensus needs at least two reviewers");
  const pathSets = replies.map((reply) => new Set(reply.findings.map((entry) => entry.path)));
  const first = pathSets[0];
  const unanimousList = [...(first ?? [])].filter((path) => pathSets.every((paths) => paths.has(path)));
  if (unanimousList.length === 0) return { verdict: "clean", findings: [] };
  const seen = new Set<string>();
  const findings: ReviewFinding[] = [];
  for (const reviewEntry of replies) {
    for (const finding of reviewEntry.findings) {
      if (!unanimousList.includes(finding.path)) continue;
      const key = keyOf(finding);
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(finding);
    }
  }
  return { verdict: "block", findings };
}

import { describe, expect, test } from "bun:test";
import { consensusReply, type ModelReply } from "#src/capabilities/truth/application/merge-findings.ts";

function reply(findings: { path: string; line?: number; detail?: string }[]): ModelReply {
  return {
    verdict: findings.length > 0 ? "block" : "clean",
    findings: findings.map((entry) => ({
      path: entry.path,
      line: entry.line ?? 1,
      detail: entry.detail ?? "a concrete defect",
      evidence: "the changed line shows it",
    })),
  };
}

describe("merge consensus", () => {
  test("a finding every reviewer reports on the same path blocks", () => {
    const verdict = consensusReply([
      reply([{ path: "src/a.ts" }]),
      reply([{ path: "src/a.ts" }]),
      reply([{ path: "src/a.ts" }]),
    ]);
    expect(verdict.verdict).toBe("block");
    expect(verdict.findings).toHaveLength(1);
  });

  test("a split vote is advisory and does not block", () => {
    const verdict = consensusReply([reply([{ path: "src/a.ts" }]), reply([{ path: "src/a.ts" }]), reply([])]);
    expect(verdict.verdict).toBe("clean");
    expect(verdict.findings).toEqual([]);
  });

  test("different paths do not make a quorum", () => {
    const verdict = consensusReply([
      reply([{ path: "src/a.ts" }]),
      reply([{ path: "src/b.ts" }]),
      reply([{ path: "src/c.ts" }]),
    ]);
    expect(verdict.verdict).toBe("clean");
  });

  test("unanimous findings on one path are deduplicated", () => {
    const same = { path: "src/a.ts", line: 4, detail: "the same defect" };
    const verdict = consensusReply([reply([same]), reply([same]), reply([same])]);
    expect(verdict.verdict).toBe("block");
    expect(verdict.findings).toHaveLength(1);
  });

  test("fewer than two reviewers is refused", () => {
    expect(() => consensusReply([reply([])])).toThrow("at least two");
  });
});

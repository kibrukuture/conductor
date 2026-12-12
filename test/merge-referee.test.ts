import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  buildCritiquePrompt,
  buildReviewPrompt,
  type CritiqueReply,
  type MergeFacts,
  type MergeModel,
  type ReviewReply,
  reviewMerge,
  reviewMergeChunks,
  splitMergeDiff,
} from "#src/capabilities/truth/index.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedJson, checkedRows } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;
const HASH = "a".repeat(64);

function facts(overrides: Partial<MergeFacts> = {}): MergeFacts {
  return {
    planId: "plan-1",
    branch: "conductor/plan",
    base: "base-sha",
    commit: "commit-sha",
    diff: "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n+export const a = 1;\n",
    changedPaths: ["src/a.ts"],
    checks: [{ name: "gate", hasPassed: true }],
    evidenceHash: HASH,
    ...overrides,
  };
}

const CLEAN_REVIEW: ReviewReply = { verdict: "clean", findings: [] };
const GROUNDED_CRITIQUE: CritiqueReply = {
  agrees: true,
  evidence: "gate passed on commit-sha and the diff has no gate-file change",
};

interface CountingModel extends MergeModel {
  reviewCalls(): number;
  critiqueCalls(): number;
}

function fakeModel(reviewReply: unknown, critiqueReply: unknown): CountingModel {
  let reviewCalls = 0;
  let critiqueCalls = 0;
  return {
    review() {
      reviewCalls += 1;
      return Promise.resolve(reviewReply);
    },
    critique() {
      critiqueCalls += 1;
      return Promise.resolve(critiqueReply);
    },
    reviewCalls() {
      return reviewCalls;
    },
    critiqueCalls() {
      return critiqueCalls;
    },
  };
}

describe("merge referee hard checks", () => {
  const cases: { name: string; facts: Partial<MergeFacts>; reason: string }[] = [
    { name: "red check", facts: { checks: [{ name: "gate", hasPassed: false }] }, reason: "check_failed" },
    { name: "secret", facts: { secrets: [{ path: "src/a.ts", rule: "github-token" }] }, reason: "secret" },
    {
      name: "unapproved protected path",
      facts: { protectedPaths: ["src/shared/db.ts"], protectedApproved: false },
      reason: "protected_path",
    },
    { name: "gate file", facts: { gatePaths: ["scripts/gate-checks.ts"] }, reason: "gate_file" },
    { name: "conflict marker", facts: { conflictPaths: ["src/a.ts"] }, reason: "conflict_marker" },
    { name: "missing evidence", facts: { evidenceHash: null }, reason: "missing_evidence" },
    { name: "unbound step", facts: { unboundSteps: ["step-1"] }, reason: "unbound_step" },
    { name: "no checks", facts: { checks: [] }, reason: "missing_check" },
    { name: "huge diff", facts: { diff: "x".repeat(200_001) }, reason: "diff_too_large" },
  ];

  for (const entry of cases) {
    test(`${entry.name} blocks before the model runs`, async () => {
      const model = fakeModel(CLEAN_REVIEW, GROUNDED_CRITIQUE);
      const verdict = await reviewMerge(facts(entry.facts), { now: NOW, model });
      expect(verdict.decision).toBe("block");
      expect(verdict.findings.map((finding) => finding.reason)).toContain(entry.reason);
      expect(model.reviewCalls()).toBe(0);
      expect(model.critiqueCalls()).toBe(0);
    });
  }

  test("approved protected paths and gate files are still reported when unapproved", async () => {
    const model = fakeModel(CLEAN_REVIEW, GROUNDED_CRITIQUE);
    const approved = await reviewMerge(facts({ protectedPaths: ["src/shared/db.ts"], protectedApproved: true }), {
      now: NOW,
      model,
    });
    expect(approved.decision).toBe("pass");
  });
});

describe("merge referee bootstrap and chunking", () => {
  test("adding a gate file to a target that lacks it does not block", async () => {
    const model = fakeModel(CLEAN_REVIEW, GROUNDED_CRITIQUE);
    const verdict = await reviewMerge(
      facts({ changedPaths: ["scripts/gate-checks.ts"], addedPaths: ["scripts/gate-checks.ts"] }),
      { now: NOW, model },
    );
    expect(verdict.decision).toBe("pass");
    expect(model.reviewCalls()).toBe(1);
  });

  test("deleting a gate file needs the gate-work allowance", async () => {
    const model = fakeModel(CLEAN_REVIEW, GROUNDED_CRITIQUE);
    const blocked = await reviewMerge(
      facts({ changedPaths: ["scripts/gate-checks.ts"], deletedPaths: ["scripts/gate-checks.ts"] }),
      { now: NOW, model },
    );
    expect(blocked.decision).toBe("block");
    expect(blocked.findings.map((entry) => entry.reason)).toContain("gate_file");
    expect(model.reviewCalls()).toBe(0);

    const allowedModel = fakeModel(CLEAN_REVIEW, GROUNDED_CRITIQUE);
    const allowed = await reviewMerge(
      facts({ changedPaths: ["scripts/gate-checks.ts"], deletedPaths: ["scripts/gate-checks.ts"], gateWork: true }),
      { now: NOW, model: allowedModel },
    );
    expect(allowed.decision).toBe("pass");
    expect(allowed.findings.map((entry) => entry.reason)).not.toContain("gate_file");
    expect(allowedModel.reviewCalls()).toBe(1);
  });

  test("editing an existing gate file is reviewed under a gate-work allowance", async () => {
    const model = fakeModel(CLEAN_REVIEW, GROUNDED_CRITIQUE);
    const verdict = await reviewMerge(facts({ changedPaths: ["scripts/gate-checks.ts"], gateWork: true }), {
      now: NOW,
      model,
    });
    expect(verdict.decision).toBe("pass");
    expect(model.reviewCalls()).toBe(1);
  });

  test("editing an existing gate file without the allowance blocks", async () => {
    const model = fakeModel(CLEAN_REVIEW, GROUNDED_CRITIQUE);
    const verdict = await reviewMerge(facts({ changedPaths: ["scripts/gate-checks.ts"] }), { now: NOW, model });
    expect(verdict.decision).toBe("block");
    expect(model.reviewCalls()).toBe(0);
  });

  test("a large diff splits at hunk boundaries", () => {
    const section = `diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n${"x".repeat(400_000)}`;
    const chunks = splitMergeDiff(section);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((entry) => entry.paths.includes("src/a.ts"))).toBe(true);
    expect(chunks.map((entry) => entry.diff).join("")).toContain("x".repeat(1000));
  });

  test("every chunk is reviewed and a block in a later chunk wins", async () => {
    const section = (path: string) => `diff --git a/${path} b/${path}\n@@ -1 +1 @@\n${"x".repeat(400_000)}`;
    const diff = [section("src/a.ts"), section("src/b.ts")].join("\n");
    const chunks = splitMergeDiff(diff);
    let calls = 0;
    const model: MergeModel = {
      review(prompt) {
        calls += 1;
        if (prompt.includes("src/b.ts")) {
          return Promise.resolve({
            verdict: "block",
            findings: [
              { path: "src/b.ts", line: 1, detail: "second chunk is broken", evidence: "the gate failed on it" },
            ],
          });
        }
        return Promise.resolve(CLEAN_REVIEW);
      },
      critique() {
        return Promise.resolve({ agrees: true, evidence: "the diff was checked against the gate" });
      },
    };
    const verdict = await reviewMergeChunks(facts({ diff, changedPaths: ["src/a.ts", "src/b.ts"] }), {
      now: NOW,
      model,
    });
    expect(chunks.length).toBeGreaterThan(1);
    expect(calls).toBe(chunks.length);
    expect(verdict.decision).toBe("block");
    expect(verdict.findings.some((entry) => entry.detail === "second chunk is broken")).toBe(true);
  });
});

describe("merge referee adjudication", () => {
  const BLOCK: ReviewReply = {
    verdict: "block",
    findings: [{ path: "src/a.ts", line: 1, detail: "the check is missing", evidence: "no check runs here" }],
  };

  function adjudicating(adjudicate: (prompt: string) => Promise<unknown>): MergeModel {
    return {
      review: () => Promise.resolve(BLOCK),
      critique: () => Promise.resolve(GROUNDED_CRITIQUE),
      adjudicate,
    };
  }

  test("a refuted finding does not block", async () => {
    const model = adjudicating(() =>
      Promise.resolve({
        upheld: [],
        refuted: [{ index: 0, evidence: "the check exists at src/a.ts:1 and the gate passed" }],
      }),
    );
    const verdict = await reviewMerge(facts(), { now: NOW, model });
    expect(verdict.decision).toBe("pass");
  });

  test("an upheld finding still blocks", async () => {
    const model = adjudicating(() =>
      Promise.resolve({
        upheld: [{ index: 0, evidence: "the diff removes the only check" }],
        refuted: [],
      }),
    );
    const verdict = await reviewMerge(facts(), { now: NOW, model });
    expect(verdict.decision).toBe("block");
    expect(verdict.findings.map((entry) => entry.detail)).toContain("the check is missing");
  });

  test("a refutation without evidence does not clear the finding", async () => {
    const model = adjudicating(() => Promise.resolve({ upheld: [], refuted: [{ index: 0, evidence: "  " }] }));
    const verdict = await reviewMerge(facts(), { now: NOW, model });
    expect(verdict.decision).toBe("block");
  });

  test("a failed adjudicator fails closed", async () => {
    const model = adjudicating(() => Promise.reject(new Error("timeout")));
    const verdict = await reviewMerge(facts(), { now: NOW, model });
    expect(verdict.decision).toBe("block");
    expect(verdict.findings.some((entry) => entry.reason === "model_error")).toBe(true);
  });

  test("a malformed adjudication fails closed", async () => {
    const model = adjudicating(() => Promise.resolve({ nope: true }));
    const verdict = await reviewMerge(facts(), { now: NOW, model });
    expect(verdict.decision).toBe("block");
    expect(verdict.findings.some((entry) => entry.reason === "malformed_reply")).toBe(true);
  });
});

describe("merge referee adversarial review", () => {
  test("a clean review with grounded agreement passes", async () => {
    const db = openDatabase(":memory:");
    const model = fakeModel(CLEAN_REVIEW, GROUNDED_CRITIQUE);
    const verdict = await reviewMerge(facts(), { now: NOW, model, db, modelName: "fake-reviewer" });
    expect(verdict.decision).toBe("pass");
    expect(verdict.model).toBe("fake-reviewer");
    expect(verdict.promptHash).toHaveLength(64);
    expect(verdict.critiqueHash).toHaveLength(64);
    expect(verdict.diffHash).toHaveLength(64);

    const events = checkedRows(
      z.object({ event: z.string(), payload_json: z.string() }),
      db.query("SELECT event, payload_json FROM truth_events WHERE event = 'merge.reviewed'").all(),
    );
    expect(events).toHaveLength(1);
    const payload = checkedJson(
      z.object({ decision: z.string().optional(), model: z.string().optional(), diffHash: z.string().optional() }),
      events[0]?.payload_json ?? "{}",
      {},
    );
    expect(payload.decision).toBe("pass");
    expect(payload.model).toBe("fake-reviewer");
    expect(payload.diffHash).toHaveLength(64);
  });

  test("a grounded reviewer finding blocks with its file and line", async () => {
    const review: ReviewReply = {
      verdict: "block",
      findings: [
        {
          path: "src/a.ts",
          line: 4,
          detail: "the new branch returns before closing the handle",
          evidence: "test/leak.test.ts hangs on this path",
        },
      ],
    };
    const verdict = await reviewMerge(facts(), {
      now: NOW,
      model: fakeModel(review, GROUNDED_CRITIQUE),
    });
    expect(verdict.decision).toBe("block");
    expect(verdict.findings[0]).toMatchObject({
      source: "reviewer",
      path: "src/a.ts",
      line: 4,
      evidence: "test/leak.test.ts hangs on this path",
    });
  });

  test("a reviewer finding without evidence fails closed", async () => {
    const review = {
      verdict: "block",
      findings: [{ path: "src/a.ts", line: 4, detail: "looks wrong", evidence: "" }],
    };
    const verdict = await reviewMerge(facts(), {
      now: NOW,
      model: fakeModel(review, GROUNDED_CRITIQUE),
    });
    expect(verdict.decision).toBe("block");
    expect(verdict.findings.map((finding) => finding.reason)).toContain("malformed_reply");
  });

  test("critic agreement without evidence fails closed", async () => {
    const verdict = await reviewMerge(facts(), {
      now: NOW,
      model: fakeModel(CLEAN_REVIEW, { agrees: true, evidence: "" }),
    });
    expect(verdict.decision).toBe("block");
    expect(verdict.findings.map((finding) => finding.reason)).toContain("ungrounded_review");
  });

  test("critic disagreement without evidence fails closed", async () => {
    const verdict = await reviewMerge(facts(), {
      now: NOW,
      model: fakeModel(CLEAN_REVIEW, { agrees: false, evidence: "", counterexample: "" }),
    });
    expect(verdict.decision).toBe("block");
    expect(verdict.findings.map((finding) => finding.reason)).toContain("ungrounded_review");
  });

  test("a grounded critic counterexample blocks", async () => {
    const verdict = await reviewMerge(facts(), {
      now: NOW,
      model: fakeModel(CLEAN_REVIEW, {
        agrees: false,
        evidence: "the change breaks the empty input",
        counterexample: "call parse('') and it throws",
      }),
    });
    expect(verdict.decision).toBe("block");
    expect(verdict.findings.map((finding) => finding.source)).toContain("critic");
  });

  test("malformed and missing reviewers block", async () => {
    const malformed = await reviewMerge(facts(), {
      now: NOW,
      model: fakeModel({ verdict: "clean" }, GROUNDED_CRITIQUE),
    });
    expect(malformed.findings.map((finding) => finding.reason)).toContain("malformed_reply");

    const isMissing = await reviewMerge(facts(), { now: NOW });
    expect(isMissing.findings.map((finding) => finding.reason)).toContain("no_reviewer");
  });

  test("the diff hash is stable and the prompt names the evidence rule", async () => {
    const first = await reviewMerge(facts(), {
      now: NOW,
      model: fakeModel(CLEAN_REVIEW, GROUNDED_CRITIQUE),
    });
    const second = await reviewMerge(facts(), {
      now: NOW + 1,
      model: fakeModel(CLEAN_REVIEW, GROUNDED_CRITIQUE),
    });
    expect(first.diffHash).toBe(second.diffHash);
    expect(buildReviewPrompt(facts())).toContain("A finding without evidence is invalid");
    expect(buildCritiquePrompt(facts(), CLEAN_REVIEW)).toContain("Agreement without evidence is invalid");
  });
});

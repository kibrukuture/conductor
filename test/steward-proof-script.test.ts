import { describe, expect, test } from "bun:test";
import { evaluateStewardProof, type StewardProofPlan, type StewardProofSnapshot } from "#scripts/steward-proof.ts";
import { mustExist } from "#src/shared/core.ts";

function plan(overrides: Partial<StewardProofPlan> = {}): StewardProofPlan {
  return {
    id: "proof",
    title: "Steward proof 01",
    status: "done",
    createdAt: 1,
    finishStatus: "merged",
    mergeCommit: "merge-sha",
    mergedAt: 1,
    branchDeletedAt: 1,
    hasMergeEvent: true,
    stepsSettled: true,
    landed: true,
    ...overrides,
  };
}

function snapshot(overrides: Partial<StewardProofSnapshot> = {}): StewardProofSnapshot {
  const first = plan();
  const active = plan({
    id: "active",
    title: "Steward proof 02",
    status: "active",
    finishStatus: "none",
    mergeCommit: null,
    mergedAt: null,
    branchDeletedAt: null,
    hasMergeEvent: false,
    stepsSettled: false,
    landed: false,
  });
  const drafts = Array.from({ length: 8 }, (_, index) =>
    plan({
      id: `draft-${index}`,
      title: `Steward proof ${String(index + 3).padStart(2, "0")}`,
      status: "draft",
      finishStatus: "none",
      mergeCommit: null,
      mergedAt: null,
      branchDeletedAt: null,
      hasMergeEvent: false,
      stepsSettled: false,
      landed: false,
    }),
  );
  return {
    first,
    activePlans: [active],
    draftPlans: drafts,
    handoffs: [{ chosenPlanId: "active", idempotencyKey: "handoff-key" }],
    oldestCandidateId: "active",
    ...overrides,
  };
}

describe("the Steward proof evaluator", () => {
  test("a complete landed proof has no issues", () => {
    expect(evaluateStewardProof(snapshot())).toEqual([]);
  });

  test("each missing first-plan fact is named", () => {
    expect(evaluateStewardProof(snapshot({ first: null }))).toContain("first proof plan is missing");
    expect(evaluateStewardProof(snapshot({ first: plan({ status: "active" }) }))).toContain("first plan is not done");
    expect(evaluateStewardProof(snapshot({ first: plan({ finishStatus: "waiting" }) }))).toContain(
      "first finish is not merged",
    );
    expect(evaluateStewardProof(snapshot({ first: plan({ mergeCommit: null }) }))).toContain(
      "first finish has no merge commit",
    );
    expect(evaluateStewardProof(snapshot({ first: plan({ mergedAt: null }) }))).toContain(
      "first finish has no merged_at",
    );
    expect(evaluateStewardProof(snapshot({ first: plan({ branchDeletedAt: null }) }))).toContain(
      "first finish has no branch_deleted_at",
    );
    expect(evaluateStewardProof(snapshot({ first: plan({ hasMergeEvent: false }) }))).toContain(
      "first plan has no plan.merged event",
    );
    expect(evaluateStewardProof(snapshot({ first: plan({ stepsSettled: false }) }))).toContain(
      "first plan has unfinished steps",
    );
    expect(evaluateStewardProof(snapshot({ first: plan({ landed: false }) }))).toContain("first plan is not landed");
  });

  test("the pool counts are exact", () => {
    expect(evaluateStewardProof(snapshot({ activePlans: [] }))).toContain(
      "expected exactly one active proof plan, found 0",
    );
    const activePlan = mustExist(snapshot().activePlans[0], "active");
    expect(evaluateStewardProof(snapshot({ activePlans: [activePlan, activePlan] }))).toContain(
      "expected exactly one active proof plan, found 2",
    );
    expect(evaluateStewardProof(snapshot({ draftPlans: snapshot().draftPlans.slice(0, 7) }))).toContain(
      "expected 8 draft proof plans, found 7",
    );
    expect(evaluateStewardProof(snapshot({ handoffs: [] }))).toContain(
      "expected exactly one steward.handoff decision, found 0",
    );
    expect(
      evaluateStewardProof(
        snapshot({
          handoffs: [
            { chosenPlanId: "active", idempotencyKey: "one" },
            { chosenPlanId: "active", idempotencyKey: "two" },
          ],
        }),
      ),
    ).toContain("expected exactly one steward.handoff decision, found 2");
  });

  test("the active plan must be the oldest candidate and the handoff unique", () => {
    expect(evaluateStewardProof(snapshot({ oldestCandidateId: "other" }))).toContain(
      "active proof plan active is not the oldest candidate other",
    );
    expect(
      evaluateStewardProof(
        snapshot({
          handoffs: [
            { chosenPlanId: "active", idempotencyKey: "same" },
            { chosenPlanId: "active", idempotencyKey: "same" },
          ],
        }),
      ),
    ).toContain("duplicate handoff idempotency key");
  });
});

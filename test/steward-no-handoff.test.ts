import { describe, expect, test } from "bun:test";
import {
  ensurePlanFinish,
  movePlanFinishStatus,
  recordFinishMerge,
} from "#src/capabilities/plans/adapters/finish-record.ts";
import { isPlanLanded } from "#src/capabilities/steward/application/landed.ts";
import { observeStewardPlan } from "#src/capabilities/steward/application/slot.ts";
import type { LandedPorts } from "#src/capabilities/steward/domain/landed.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { addPlan, addStep, NOW, slotBase, slotSnapshot } from "#test/steward-slot-fixture.ts";

function fakePorts(originBranchExists: boolean): LandedPorts {
  return {
    localBranchExists: () => false,
    originBranchExists: () => originBranchExists,
    isAncestor: () => true,
    findOpenPr: () => Promise.resolve(null),
    findMergedPr: () => Promise.resolve(null),
  };
}

function completeFinish(db: ReturnType<typeof slotBase>, planId: string): void {
  ensurePlanFinish(db, planId, NOW);
  movePlanFinishStatus(db, planId, "pending", NOW);
  recordFinishMerge(db, planId, { number: 7, url: "https://example.test/pr/7", headSha: "head-sha" }, "merge-sha", NOW);
  movePlanFinishStatus(db, planId, "merged", NOW);
  appendTruthEvent(db, {
    stepId: null,
    runId: null,
    event: "plan.merged",
    commitSha: "head-sha",
    payload: {
      planId,
      branch: `conductor/${planId}`,
      head: "head-sha",
      mergeCommit: "merge-sha",
      base: "master",
      pr: 7,
      url: "https://example.test/pr/7",
    },
    now: NOW,
  });
}

describe("the Steward slot does not hand off unfinished work", () => {
  test("the handed-off blocked plan is the slot", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-blocked", status: "blocked" });
    const slot = observeStewardPlan(slotSnapshot(db), "pl-blocked");
    expect(slot.kind).toBe("blocked");
    expect(slot.plan?.id).toBe("pl-blocked");
    expect(slot.hasMultipleActivePlans).toBe(false);
  });

  test("an unrelated blocked plan is not the slot", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-other", status: "blocked" });
    addPlan(db, { id: "pl-mine", status: "done", createdAt: NOW + 1 });
    const slot = observeStewardPlan(slotSnapshot(db), "pl-mine");
    expect(slot.kind).toBe("done");
    expect(slot.plan?.id).toBe("pl-mine");
  });

  test("the handed-off paused plan is the slot", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-paused", status: "paused" });
    const slot = observeStewardPlan(slotSnapshot(db), "pl-paused");
    expect(slot.kind).toBe("paused");
    expect(slot.plan?.id).toBe("pl-paused");
  });

  test("an unrelated paused plan is not the slot", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-other", status: "paused" });
    addPlan(db, { id: "pl-mine", status: "done", createdAt: NOW + 1 });
    const slot = observeStewardPlan(slotSnapshot(db), "pl-mine");
    expect(slot.kind).toBe("done");
    expect(slot.plan?.id).toBe("pl-mine");
  });

  test("a done plan without a merge is observed as done and is not landed", async () => {
    const db = slotBase();
    addPlan(db, {
      id: "pl-done",
      status: "done",
      branch: "conductor/pl-done",
      baseCommit: "base-sha",
      finalCheck: "passed",
    });
    addStep(db, "pl-done", "done");

    const slot = observeStewardPlan(slotSnapshot(db), "pl-done");
    expect(slot.kind).toBe("done");
    expect(slot.plan?.id).toBe("pl-done");

    const landed = await isPlanLanded(db, fakePorts(false), "pl-done");
    expect(landed.landed).toBe(false);
    expect(landed.missing).toContain("finish_record");
  });

  test("a merged plan whose branch still exists is observed as done and is not landed", async () => {
    const db = slotBase();
    addPlan(db, {
      id: "pl-merged",
      status: "done",
      branch: "conductor/pl-merged",
      baseCommit: "base-sha",
      finalCheck: "passed",
    });
    addStep(db, "pl-merged", "done");
    completeFinish(db, "pl-merged");

    const slot = observeStewardPlan(slotSnapshot(db), "pl-merged");
    expect(slot.kind).toBe("done");
    expect(slot.plan?.id).toBe("pl-merged");

    const landed = await isPlanLanded(db, fakePorts(true), "pl-merged");
    expect(landed.landed).toBe(false);
    expect(landed.missing).toContain("origin_branch");
  });
});

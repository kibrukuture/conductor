import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createProofHarness, type ProofHarness } from "#scripts/graph-proof.ts";
import { advancePlanGraph, getPlan, listActiveClaims, listEdges } from "#src/capabilities/plans/index.ts";
import { allocateSeat } from "#src/capabilities/sessions/index.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { mustExist } from "#src/shared/core.ts";

const harnesses: ProofHarness[] = [];

afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.cleanup();
});

function harness(): ProofHarness {
  const created = createProofHarness();
  harnesses.push(created);
  return created;
}

describe("the proof harness", () => {
  test("creates two roots, a join and two dependents in a copied workspace", () => {
    const proof = harness();
    const plans = [
      proof.plans.rootA,
      proof.plans.rootB,
      proof.plans.join,
      proof.plans.dependentA,
      proof.plans.dependentB,
    ];

    expect(plans.length).toBe(5);
    for (const plan of plans) expect(plan.status).toBe("draft");
    expect(existsSync(proof.dbPath)).toBe(true);
    expect(existsSync(`${proof.workspaceRoot}/.git`)).toBe(true);

    const edges = listEdges(proof.conductor.db, proof.campaign.id);
    expect(edges.map((edge) => `${edge.fromPlanId}->${edge.toPlanId}`).sort()).toEqual(
      [
        `${proof.plans.join.id}->${proof.plans.rootA.id}`,
        `${proof.plans.join.id}->${proof.plans.rootB.id}`,
        `${proof.plans.dependentA.id}->${proof.plans.join.id}`,
        `${proof.plans.dependentB.id}->${proof.plans.join.id}`,
      ].sort(),
    );
  });
});

describe("the roots", () => {
  test("the frontier admits two roots in two worktrees with disjoint claims", async () => {
    const proof = harness();
    const advances = await advancePlanGraph(proof.conductor);
    const admitted = advances.flatMap((advance) => advance.admittedPlanIds);

    expect(new Set(admitted)).toEqual(new Set([proof.plans.rootA.id, proof.plans.rootB.id]));
    expect(getPlan(proof.conductor.db, proof.plans.rootA.id)?.status).toBe("active");
    expect(getPlan(proof.conductor.db, proof.plans.rootB.id)?.status).toBe("active");
    expect(getPlan(proof.conductor.db, proof.plans.join.id)?.status).toBe("draft");

    const seatA = await allocateSeat(proof.conductor, proof.plans.rootA.id);
    const seatB = await allocateSeat(proof.conductor, proof.plans.rootB.id);
    const worktreeA = mustExist(seatA.worktreePath, "worktreeA");
    const worktreeB = mustExist(seatB.worktreePath, "worktreeB");
    expect(worktreeA).not.toBe(worktreeB);
    expect(existsSync(worktreeA)).toBe(true);
    expect(existsSync(worktreeB)).toBe(true);

    const claims = listActiveClaims(proof.conductor.db, proof.campaign.id)
      .map((claim) => claim.surface)
      .sort();
    expect(claims).toEqual(["src/root-a.ts", "src/root-b.ts"]);
  });
});

describe("the join", () => {
  test("waits for both roots and admits after the second merge", async () => {
    const proof = harness();
    await advancePlanGraph(proof.conductor);

    const merge = (planId: string) => {
      appendTruthEvent(proof.conductor.db, {
        stepId: null,
        runId: null,
        event: "plan.merged",
        payload: { planId },
        now: proof.conductor.now,
      });
      proof.conductor.db.query("UPDATE plans SET status = 'done' WHERE id = ?").run(planId);
    };

    merge(proof.plans.rootA.id);
    const afterFirst = await advancePlanGraph(proof.conductor);
    expect(afterFirst.flatMap((advance) => advance.admittedPlanIds)).toEqual([]);
    expect(getPlan(proof.conductor.db, proof.plans.join.id)?.status).toBe("draft");
    const claimsAfterFirst = listActiveClaims(proof.conductor.db, proof.campaign.id).map((claim) => claim.surface);
    expect(claimsAfterFirst).not.toContain("src/root-a.ts");
    expect(claimsAfterFirst).toContain("src/root-b.ts");

    merge(proof.plans.rootB.id);
    const afterSecond = await advancePlanGraph(proof.conductor);
    expect(afterSecond.flatMap((advance) => advance.admittedPlanIds)).toEqual([proof.plans.join.id]);
    expect(getPlan(proof.conductor.db, proof.plans.join.id)?.status).toBe("active");
    const claimsAfterSecond = listActiveClaims(proof.conductor.db, proof.campaign.id).map((claim) => claim.surface);
    expect(claimsAfterSecond).not.toContain("src/root-b.ts");
    expect(claimsAfterSecond).toContain("src/join.ts");
  });
});

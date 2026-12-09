import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createProofHarness, type ProofHarness } from "#scripts/graph-proof.ts";
import { listEdges } from "#src/capabilities/plans/application/graph/graph-store.ts";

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

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createProofHarness, type ProofHarness } from "#scripts/graph-proof.ts";
import { runCli } from "#src/app/cli/run.ts";
import { admitPlan, advancePlanGraph, getPlan, listActiveClaims, listEdges } from "#src/capabilities/plans/index.ts";
import { allocateSeat } from "#src/capabilities/sessions/index.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { errorOf, jsonRecord, listIn, recordIn } from "#test/helpers.ts";

// The file covers the live proof sequence: five plans, the two-root frontier,
// two seats and worktrees, the shared-surface conflict and holder, the join
// after both merges, the restart and the status agreement.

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

describe("the shared surface", () => {
  test("a sixth plan waits and names the claim holder", async () => {
    const proof = harness();
    await advancePlanGraph(proof.conductor);
    const shared = proof.conductor.createPlan({
      sessionId: proof.plans.rootA.session_id,
      title: "shared surface",
      goal: "shared surface",
      steps: [
        {
          key: "s1",
          title: "s1",
          description: "s1",
          acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
        },
      ],
      campaignId: proof.campaign.id,
      contractKey: "shared-surface",
      surfaces: ["src/root-a.ts"],
    });

    let caught: unknown;
    try {
      await admitPlan(proof.conductor, {
        campaignId: proof.campaign.id,
        planId: shared.id,
        waveId: "shared-wave",
        claims: [{ surface: "src/root-a.ts", kind: "path" }],
        now: proof.conductor.now,
      });
    } catch (error) {
      caught = error;
    }

    const failure = errorOf(caught);
    expect(failure.code).toBe("conflict");
    expect(JSON.stringify(failure.details)).toContain(proof.plans.rootA.id);
    expect(getPlan(proof.conductor.db, shared.id)?.status).toBe("draft");
    const advances = await advancePlanGraph(proof.conductor);
    expect(advances.flatMap((advance) => advance.admittedPlanIds)).not.toContain(shared.id);
  });
});

describe("the restart", () => {
  test("a second host admits nothing twice and loses no draft", async () => {
    const proof = harness();
    await advancePlanGraph(proof.conductor);
    const admissions = (planId: string) =>
      mustExist(
        rowOf<{ n: number }>(
          proof.conductor.db.query("SELECT COUNT(*) AS n FROM plan_admissions WHERE plan_id = ?").get(planId),
        ),
        "row",
      ).n;
    const rootAAdmissions = admissions(proof.plans.rootA.id);
    const rootBAdmissions = admissions(proof.plans.rootB.id);
    const claimsBefore = listActiveClaims(proof.conductor.db, proof.campaign.id)
      .map((claim) => `${claim.planId}:${claim.surface}`)
      .sort();

    const restarted = proof.restart();
    const advances = await advancePlanGraph(restarted);

    expect(advances.flatMap((advance) => advance.admittedPlanIds)).toEqual([]);
    expect(getPlan(restarted.db, proof.plans.rootA.id)?.status).toBe("active");
    expect(getPlan(restarted.db, proof.plans.rootB.id)?.status).toBe("active");
    expect(admissions(proof.plans.rootA.id)).toBe(rootAAdmissions);
    expect(admissions(proof.plans.rootB.id)).toBe(rootBAdmissions);
    const claimsAfter = listActiveClaims(restarted.db, proof.campaign.id)
      .map((claim) => `${claim.planId}:${claim.surface}`)
      .sort();
    expect(claimsAfter).toEqual(claimsBefore);
    for (const plan of [proof.plans.join, proof.plans.dependentA, proof.plans.dependentB]) {
      expect(getPlan(restarted.db, plan.id)?.status).toBe("draft");
    }
  });
});

describe("the status view", () => {
  test("the status view and the command line agree on the frontier", async () => {
    const proof = harness();
    const planIds = [
      proof.plans.rootA.id,
      proof.plans.rootB.id,
      proof.plans.join.id,
      proof.plans.dependentA.id,
      proof.plans.dependentB.id,
    ];
    const status = recordIn(proof.conductor.status(), "graphStatus");
    const statusFrontier = listIn(status, "frontierPlanIds").filter((id) => planIds.includes(String(id)));

    const output: string[] = [];
    const code = await runCli(["campaign", "graph", "status", "--campaign", proof.campaign.id], {
      conductor: proof.conductor,
      db: proof.conductor.db,
      config: proof.conductor.config,
      out: (text) => output.push(text),
      err: (text) => output.push(text),
    });

    expect(code).toBe(0);
    const cli = jsonRecord(output.join(""));
    expect(listIn(cli, "frontier")).toEqual(statusFrontier);
    expect(statusFrontier.length).toBe(2);
  });
});

describe("the full sequence", () => {
  test("runs every proof step on one harness", async () => {
    const proof = harness();
    const { rootA, rootB, join, dependentA, dependentB } = proof.plans;

    const first = await advancePlanGraph(proof.conductor);
    expect(new Set(first.flatMap((advance) => advance.admittedPlanIds))).toEqual(new Set([rootA.id, rootB.id]));

    const seatA = await allocateSeat(proof.conductor, rootA.id);
    const seatB = await allocateSeat(proof.conductor, rootB.id);
    expect(mustExist(seatA.worktreePath, "worktreeA")).not.toBe(mustExist(seatB.worktreePath, "worktreeB"));

    const shared = proof.conductor.createPlan({
      sessionId: rootA.session_id,
      title: "shared",
      goal: "shared",
      steps: [
        {
          key: "s1",
          title: "s1",
          description: "s1",
          acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
        },
      ],
      campaignId: proof.campaign.id,
      contractKey: "shared-surface",
      surfaces: ["src/root-a.ts"],
    });
    let caught: unknown;
    try {
      await admitPlan(proof.conductor, {
        campaignId: proof.campaign.id,
        planId: shared.id,
        waveId: "shared",
        claims: [{ surface: "src/root-a.ts", kind: "path" }],
        now: proof.conductor.now,
      });
    } catch (error) {
      caught = error;
    }
    expect(errorOf(caught).code).toBe("conflict");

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
    merge(rootA.id);
    const afterFirst = await advancePlanGraph(proof.conductor);
    expect(afterFirst.flatMap((advance) => advance.admittedPlanIds)).toEqual([shared.id]);
    expect(getPlan(proof.conductor.db, join.id)?.status).toBe("draft");
    merge(rootB.id);
    expect((await advancePlanGraph(proof.conductor)).flatMap((advance) => advance.admittedPlanIds)).toEqual([join.id]);

    const restarted = proof.restart();
    expect((await advancePlanGraph(restarted)).flatMap((advance) => advance.admittedPlanIds)).toEqual([]);
    for (const plan of [join, dependentA, dependentB]) {
      expect(getPlan(restarted.db, plan.id)?.status).not.toBe("cancelled");
    }
    expect(getPlan(restarted.db, dependentA.id)?.status).toBe("draft");
    expect(getPlan(restarted.db, dependentB.id)?.status).toBe("draft");
  });
});

import { describe, expect, test } from "bun:test";
import { statusSnapshot } from "#src/app/status-card.ts";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { statusPlans } from "#src/engine/status-model.ts";
import { mustExist, unknownList } from "#src/shared/core.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

function run(
  ctx: ReturnType<typeof makeCtx>,
  input: {
    id: string;
    stepId: string;
    attempt: number;
    status: string;
    startedAt: number | null;
    endedAt: number | null;
    resultCommit: string | null;
    resultTree: string | null;
    changedPaths: string | null;
    noCodeChange: number;
    evidencePath: string | null;
  },
): void {
  ctx.db
    .query(
      `INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, ended_at, base_commit,
         result_commit, result_tree, changed_paths_json, no_code_change, evidence_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'base', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.stepId,
      ctx.sessionId,
      input.attempt,
      input.status,
      input.startedAt,
      input.endedAt,
      input.resultCommit,
      input.resultTree,
      input.changedPaths,
      input.noCodeChange,
      input.evidencePath,
      input.startedAt ?? 0,
      input.endedAt ?? input.startedAt ?? 0,
    );
}

describe("status model", () => {
  test("a plan carries its steps, derived times and proof", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "status model",
      goal: "g",
      steps: [
        { key: "s1", title: "one", description: "d", acceptance: [{ kind: "command", command: "true" }] },
        {
          key: "s2",
          title: "two",
          description: "d",
          dependsOn: ["s1"],
          acceptance: [{ kind: "command", command: "true" }],
        },
        {
          key: "s3",
          title: "three",
          description: "d",
          dependsOn: ["s2"],
          acceptance: [{ kind: "command", command: "true" }],
        },
        {
          key: "s4",
          title: "four",
          description: "d",
          dependsOn: ["s3"],
          acceptance: [{ kind: "command", command: "true" }],
        },
      ],
    });
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    const steps = getPlanSteps(ctx.db, plan.id);
    const s1 = mustExist(
      steps.find((step) => step.key === "s1"),
      "s1",
    );
    const s2 = mustExist(
      steps.find((step) => step.key === "s2"),
      "s2",
    );
    const s3 = mustExist(
      steps.find((step) => step.key === "s3"),
      "s3",
    );
    const s4 = mustExist(
      steps.find((step) => step.key === "s4"),
      "s4",
    );
    ctx.db.query("UPDATE steps SET status = 'done', attempt_count = 2, max_attempts = 3 WHERE id = ?").run(s1.id);
    ctx.db.query("UPDATE steps SET status = 'running', attempt_count = 1 WHERE id = ?").run(s2.id);
    ctx.db
      .query("UPDATE steps SET status = 'blocked', dispatch_blocked_json = ? WHERE id = ?")
      .run(JSON.stringify({ gate: "lease_held", detail: "waiting" }), s3.id);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE id = ?").run(s4.id);
    run(ctx, {
      id: "run-s1",
      stepId: s1.id,
      attempt: 2,
      status: "succeeded",
      startedAt: 1_000,
      endedAt: 3_000,
      resultCommit: "c1",
      resultTree: "t1",
      changedPaths: '["a.ts"]',
      noCodeChange: 0,
      evidencePath: ".conductor/evidence/s1/manifest.json",
    });
    run(ctx, {
      id: "run-s2",
      stepId: s2.id,
      attempt: 1,
      status: "running",
      startedAt: 5_000,
      endedAt: null,
      resultCommit: null,
      resultTree: null,
      changedPaths: null,
      noCodeChange: 0,
      evidencePath: null,
    });

    const plans = statusPlans(ctx.db, ctx.clock.now());
    expect(plans).toHaveLength(1);
    const view = mustExist(plans[0], "plan");
    expect(view.currentStepId).toBe(s2.id);
    expect(view.currentStep).toBe("s2");
    expect(view.doneSteps).toBe(2);
    expect(view.totalSteps).toBe(4);

    const s1View = mustExist(
      view.steps.find((step) => step.key === "s1"),
      "s1 view",
    );
    expect(s1View.truth).toBe("proven");
    expect(s1View.commit).toBe("c1");
    expect(s1View.startedAt).toBe(1_000);
    expect(s1View.endedAt).toBe(3_000);
    expect(s1View.durationMs).toBe(2_000);
    expect(s1View.evidence).toContain("manifest.json");
    expect(s1View.attempt).toBe(2);
    expect(s1View.maxAttempts).toBe(3);

    const s2View = mustExist(
      view.steps.find((step) => step.key === "s2"),
      "s2 view",
    );
    expect(s2View.truth).toBe("none");
    expect(s2View.startedAt).toBe(5_000);
    expect(s2View.endedAt).toBeNull();
    expect(s2View.durationMs).toBeNull();
    expect(s2View.acceptance).toBe("true");
    expect(s2View.dependsOn).toEqual(["s1"]);

    const s3View = mustExist(
      view.steps.find((step) => step.key === "s3"),
      "s3 view",
    );
    expect(s3View.blockedReason).toContain("lease_held");

    const s4View = mustExist(
      view.steps.find((step) => step.key === "s4"),
      "s4 view",
    );
    expect(s4View.truth).toBe("unproven");
    expect(s4View.blockedReason).toContain("no run");
  });

  test("the card and the status command read the same plan and step model", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "shared",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [{ kind: "command", command: "true" }] }],
    });
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);

    const fromCard = statusSnapshot(ctx.conductor).plans;
    expect(fromCard).toHaveLength(1);
    const status = ctx.conductor.status();
    const fromStatus = unknownList(status["plans"]);
    expect(fromStatus).toHaveLength(1);
    const statusPlan = mustExist(fromStatus[0], "status plan");
    expect(JSON.stringify(statusPlan)).toContain('"currentStepId"');
    expect(JSON.stringify(statusPlan)).toContain('"steps"');
    expect(JSON.stringify(fromCard[0])).toContain('"steps"');
  });
});

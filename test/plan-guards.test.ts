import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { completeVerification, evaluatePlan } from "#src/engine/domain.ts";
import { statusPlan } from "#src/engine/status-model.ts";
import { DEFAULT_CONFIG } from "#src/shared/config-defaults.ts";
import { mustExist, parseJson, row as rowOf } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

const STEP = {
  key: "s1",
  title: "first",
  description: "do the work",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

function createPlan(ctx: TestCtx, steps = [STEP]) {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "guards",
    goal: "close the holes",
    steps,
  });
}

function settlePlan(ctx: TestCtx, planId: string): void {
  ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(planId);
  ctx.db.query("UPDATE plans SET status = 'active', final_check_status = 'passed' WHERE id = ?").run(planId);
}

function documentOf(ctx: TestCtx, planId: string): string {
  const plan = mustExist(getPlan(ctx.db, planId), "plan");
  const step = mustExist(getPlanSteps(ctx.db, planId)[0], "step");
  const relative = ctx.conductor.writePlanDocument(plan, step, ctx.root);
  return readFileSync(join(ctx.root, relative), "utf8");
}

describe("the new plan guards", () => {
  test("a repo plan with no base is blocked with no_base_commit, never done", () => {
    const ctx = makeCtx({ attach: true });
    const plan = createPlan(ctx);
    settlePlan(ctx, plan.id);
    const gitInit = Bun.spawnSync(["git", "-C", ctx.root, "init", "-q"], { stdout: "pipe", stderr: "pipe" });
    expect(gitInit.exitCode).toBe(0);

    expect(evaluatePlan(ctx.db, plan.id, ctx.clock.now())).toBe("blocked");
    const row = mustExist(getPlan(ctx.db, plan.id), "plan");
    expect(row.finish_status).toBe("failed");
    const error = parseJson<Record<string, unknown>>(row.finish_error_json ?? "{}", {});
    expect(error["check"]).toBe("no_base_commit");
  });

  test("outside a repository the no-base exception still completes", () => {
    const ctx = makeCtx({ attach: true });
    const plan = createPlan(ctx);
    settlePlan(ctx, plan.id);
    expect(evaluatePlan(ctx.db, plan.id, ctx.clock.now())).toBe("done");
    expect(mustExist(getPlan(ctx.db, plan.id), "plan").finish_status).toBe("none");
  });

  test("currentStep skips an unverified step and names a dispatchable one", () => {
    const ctx = makeCtx({ attach: true });
    const plan = createPlan(ctx, [
      STEP,
      {
        key: "s2",
        title: "second",
        description: "more work",
        acceptance: [{ kind: "command" as const, command: "true" }],
      },
    ]);
    ctx.db.query("UPDATE steps SET status = 'unverified' WHERE plan_id = ? AND key = 's1'").run(plan.id);
    ctx.db.query("UPDATE steps SET status = 'pending' WHERE plan_id = ? AND key = 's2'").run(plan.id);
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);

    const view = mustExist(statusPlan(ctx.db, plan.id), "view");
    expect(view.currentStep).toBe("s2");
    expect(view.currentStatus).toBe("pending");
  });

  test("the prompt names the actual step key", () => {
    const ctx = makeCtx({ attach: true });
    const plan = createPlan(ctx);
    const doc = documentOf(ctx, plan.id);
    expect(doc).toContain("Continue from the s1 step.");
    expect(doc).not.toContain("Continue from the currentStep step.");
  });

  test("completeVerification refuses done on an unbound succeeded run", () => {
    const ctx = makeCtx({ attach: true });
    const plan = createPlan(ctx);
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "step");
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    ctx.db.query("UPDATE steps SET status = 'verifying' WHERE id = ?").run(step.id);
    ctx.db
      .query(
        `INSERT INTO runs (id, step_id, session_id, attempt, status, result_commit, no_code_change, created_at, updated_at)
         VALUES ('run-unbound', ?, ?, 1, 'succeeded', NULL, 0, ?, ?)`,
      )
      .run(step.id, ctx.sessionId, ctx.clock.now(), ctx.clock.now());

    completeVerification(ctx.db, { stepId: step.id, hasPassed: true, now: ctx.clock.now() });
    const updated = mustExist(getPlanSteps(ctx.db, plan.id)[0], "step");
    expect(updated.status).toBe("unverified");
    expect(updated.stale_reason).toBe("unbound");
    const event = rowOf<{ n: number }>(
      ctx.db
        .query("SELECT COUNT(*) AS n FROM truth_events WHERE event = 'step.unverified' AND step_id = ?")
        .get(step.id),
    );
    expect(event?.n).toBe(1);
  });

  test("with graphAdmission off a second active plan is refused with the holder", () => {
    const ctx = makeCtx({
      attach: true,
      config: {
        ...DEFAULT_CONFIG,
        policy: { ...DEFAULT_CONFIG.policy, repoGateCommand: "true", graphAdmission: false },
      },
    });
    const first = createPlan(ctx);
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(first.id);
    const second = createPlan(ctx);
    expect(() => ctx.conductor.submitPlan(second.id)).toThrow(/already active in this workspace/);
  });

  test("with graphAdmission on two plans with no shared claim both submit", () => {
    const ctx = makeCtx({
      attach: true,
      config: {
        ...DEFAULT_CONFIG,
        policy: { ...DEFAULT_CONFIG.policy, repoGateCommand: "true", graphAdmission: true },
      },
    });
    const first = createPlan(ctx);
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(first.id);
    const second = createPlan(ctx);
    expect(() => ctx.conductor.submitPlan(second.id)).not.toThrow();
  });

  test("completeVerification accepts a bound succeeded run", () => {
    const ctx = makeCtx({ attach: true });
    const plan = createPlan(ctx);
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "step");
    ctx.db.query("UPDATE steps SET status = 'verifying' WHERE id = ?").run(step.id);
    ctx.db
      .query(
        `INSERT INTO runs (id, step_id, session_id, attempt, status, result_commit, no_code_change, created_at, updated_at)
         VALUES ('run-bound', ?, ?, 1, 'succeeded', 'abc123', 0, ?, ?)`,
      )
      .run(step.id, ctx.sessionId, ctx.clock.now(), ctx.clock.now());

    completeVerification(ctx.db, { stepId: step.id, hasPassed: true, now: ctx.clock.now() });
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "step").status).toBe("done");
  });
});

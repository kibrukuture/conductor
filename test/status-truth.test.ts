import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { type StepCheck, type StepTruth, statusPlans } from "#src/engine/status-model.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const KEYS = [
  "bound",
  "nocode",
  "unbound",
  "norun",
  "unverified",
  "stale",
  "running",
  "verifying",
  "pending",
  "ready",
  "blocked",
];

function insertRun(
  ctx: ReturnType<typeof makeCtx>,
  input: {
    id: string;
    stepId: string;
    status: string;
    startedAt: number | null;
    endedAt: number | null;
    resultCommit: string | null;
    resultTree: string | null;
    changedPaths: string | null;
    noCodeChange: number;
  },
): void {
  ctx.db
    .query(
      `INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, ended_at, base_commit,
         result_commit, result_tree, changed_paths_json, no_code_change, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, ?, 'base', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.stepId,
      ctx.sessionId,
      input.status,
      input.startedAt,
      input.endedAt,
      input.resultCommit,
      input.resultTree,
      input.changedPaths,
      input.noCodeChange,
      input.startedAt ?? 0,
      input.endedAt ?? input.startedAt ?? 0,
    );
}

describe("status truth", () => {
  test("every step state maps to the one checkbox rule", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "truth",
      goal: "g",
      steps: KEYS.map((key) => ({
        key,
        title: key,
        description: "d",
        acceptance: [{ kind: "command", command: "true" }],
      })),
    });
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    const steps = getPlanSteps(ctx.db, plan.id);
    const byKey = new Map(steps.map((step) => [step.key, step]));
    const step = (key: string) => mustExist(byKey.get(key), key);

    for (const key of ["bound", "nocode", "unbound", "norun"]) {
      ctx.db.query("UPDATE steps SET status = 'done' WHERE id = ?").run(step(key).id);
    }
    ctx.db
      .query("UPDATE steps SET status = 'unverified', stale_reason = 'truth drift' WHERE id = ?")
      .run(step("unverified").id);
    ctx.db
      .query("UPDATE steps SET status = 'stale', stale_reason = 'stale evidence' WHERE id = ?")
      .run(step("stale").id);
    for (const key of ["running", "verifying"]) {
      ctx.db.query(`UPDATE steps SET status = '${key}' WHERE id = ?`).run(step(key).id);
    }
    ctx.db.query("UPDATE steps SET status = 'pending' WHERE id = ?").run(step("pending").id);
    ctx.db.query("UPDATE steps SET status = 'ready' WHERE id = ?").run(step("ready").id);
    ctx.db
      .query("UPDATE steps SET status = 'blocked', dispatch_blocked_json = ? WHERE id = ?")
      .run(JSON.stringify({ gate: "gate", detail: "final check failed" }), step("blocked").id);

    insertRun(ctx, {
      id: "run-bound",
      stepId: step("bound").id,
      status: "succeeded",
      startedAt: 1_000,
      endedAt: 2_000,
      resultCommit: "c1",
      resultTree: "t1",
      changedPaths: '["a.ts"]',
      noCodeChange: 0,
    });
    insertRun(ctx, {
      id: "run-nocode",
      stepId: step("nocode").id,
      status: "succeeded",
      startedAt: 1_000,
      endedAt: 2_000,
      resultCommit: null,
      resultTree: null,
      changedPaths: "[]",
      noCodeChange: 1,
    });
    insertRun(ctx, {
      id: "run-unbound",
      stepId: step("unbound").id,
      status: "succeeded",
      startedAt: 1_000,
      endedAt: 2_000,
      resultCommit: null,
      resultTree: null,
      changedPaths: null,
      noCodeChange: 0,
    });
    for (const key of ["running", "verifying"]) {
      insertRun(ctx, {
        id: `run-${key}`,
        stepId: step(key).id,
        status: "running",
        startedAt: 3_000,
        endedAt: null,
        resultCommit: null,
        resultTree: null,
        changedPaths: null,
        noCodeChange: 0,
      });
    }

    const view = mustExist(statusPlans(ctx.db, ctx.clock.now())[0], "plan");
    const expectStep = (key: string, check: StepCheck, truth: StepTruth) => {
      const found = mustExist(
        view.steps.find((entry) => entry.key === key),
        key,
      );
      expect(found.check).toBe(check);
      expect(found.truth).toBe(truth);
    };

    expectStep("bound", "checked", "proven");
    expectStep("nocode", "checked", "proven");
    expectStep("unbound", "warning", "unproven");
    expectStep("norun", "warning", "unproven");
    expectStep("unverified", "warning", "unproven");
    expectStep("stale", "warning", "unproven");
    expectStep("running", "mixed", "none");
    expectStep("verifying", "mixed", "none");
    expectStep("pending", "unchecked", "none");
    expectStep("ready", "unchecked", "none");
    expectStep("blocked", "warning", "none");

    expect(
      mustExist(
        view.steps.find((entry) => entry.key === "norun"),
        "norun",
      ).blockedReason,
    ).toContain("no run");
    expect(
      mustExist(
        view.steps.find((entry) => entry.key === "unbound"),
        "unbound",
      ).blockedReason,
    ).toContain("binding");
    expect(
      mustExist(
        view.steps.find((entry) => entry.key === "unverified"),
        "unverified",
      ).blockedReason,
    ).toContain("truth drift");
    expect(
      mustExist(
        view.steps.find((entry) => entry.key === "blocked"),
        "blocked",
      ).blockedReason,
    ).toContain("gate");
  });

  test("the page renders the model's check and does not re-derive it", () => {
    const page = readFileSync(join(process.cwd(), "src/app/status-card.html"), "utf8");
    expect(page).toContain("`step ${step.status}`");
    expect(page).not.toContain("const stepCheck = ");
  });
});
